#!/usr/bin/env python3
"""Cloud-only companion. Calling once never schedules or holds a machine awake."""
import argparse
from datetime import datetime, timezone, timedelta
from zoneinfo import ZoneInfo
import fcntl
import json
import os
from pathlib import Path
import pwd
import subprocess
import time
from cloud_agent import post

_STARTED = time.time()
_MONOTONIC = time.monotonic()


def iso(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat()


def due_slot(config, now):
    duty = config.get('dutyCycle', {})
    local = datetime.fromtimestamp(now, ZoneInfo(duty.get('timezone', 'Asia/Hong_Kong')))
    for value in reversed(sorted(duty.get('scheduleSlots', ['01:17','07:17','13:17','19:17']))):
        hour, minute = map(int, value.split(':'))
        scheduled = local.replace(hour=hour, minute=minute, second=0, microsecond=0)
        if 0 <= now - scheduled.timestamp() <= duty.get('graceMinutes', 30)*60:
            return iso(scheduled.timestamp())
    return None


def reader_command(config):
    from reader_profile import resolve_profile
    profile = resolve_profile(config['readerAccount'])
    username = profile['linuxUser']
    home = pwd.getpwnam(username).pw_dir
    environment = ['HOME='+home, 'PATH=/opt/x-login/bin:/usr/bin:/bin', 'TWITTER_BROWSER=firefox']
    if profile.get('stateDir'):
        environment.append('X_READER_STATE='+profile['stateDir'])
    return ['sudo','-n','runuser','-u',username,'--','env','-i',*environment,
            '/opt/x-login/bin/python','-B',str(Path(__file__).with_name('history_agent.py'))]


def persist(path, state):
    temporary = path.with_suffix('.tmp')
    with temporary.open('w') as out:
        json.dump(state, out)
        out.flush()
        os.fsync(out.fileno())
    temporary.replace(path)


def slot_records(directory):
    records=[]
    for marker in (Path(directory)/'.platform-worker').glob('slot-*'):
        try:
            value=json.loads(marker.read_text())
            if isinstance(value,dict) and value.get('slot') and value.get('status'):
                records.append(value)
        except (OSError,ValueError):
            continue
    # Durable metadata only; cap payload and retain the newest successful/failed slots.
    return sorted(records,key=lambda r:r.get('completedAt',''))[-500:]


def once(directory, request=post, now=None, collector_slots=None, stop=False):
    """Call after normal controls; collector_slots contains actual durable results."""
    now = time.time() if now is None else now
    operation_start=time.monotonic()
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    state_path = directory / 'history-supervisor.json'
    with (directory/'history-supervisor.lock').open('a') as own_lock:
        try:
            fcntl.flock(own_lock, fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            return {'status':'busy'}
        state = json.loads(state_path.read_text()) if state_path.exists() else {}
        last_tick = state.get('lastTick', now)
        # A gap or graceful stop is observed downtime, not a claim of continuous uptime.
        idle = state.get('idleAt')
        wake = state.get('wakeAt')
        elapsed_active=operation_start-state.get('lastMonotonic',operation_start)
        suspended=now-last_tick>120 and (state.get('processId')!=os.getpid() or now-last_tick-elapsed_active>120)
        if state.get('stoppedAt') or suspended:
            idle, wake = state.pop('stoppedAt', None) or iso(last_tick), iso(now)
        runner = dict(healthy=True, historyStatus=state.get('historyStatus','idle'), startedAt=iso(_STARTED), schedulerAt=iso(now),
                      idleAt=idle, wakeAt=wake, processId=os.getpid(),
                      processUptimeSeconds=max(0,time.monotonic()-_MONOTONIC), collectorSlots=collector_slots or state.get('collectorSlots', []))
        boot_file = Path('/proc/sys/kernel/random/boot_id')
        runner['bootId'] = boot_file.read_text().strip() if boot_file.exists() else 'process-'+str(os.getpid())
        if stop:
            state.update(stoppedAt=iso(now),lastTick=now)
            persist(state_path,state)
            return {'status':'stopped'}
        config = request('/api/runner/history-config', {})
        config = config.get('config',config)
        slot = due_slot(config, now)
        minimum = max(7200,min(21600,config.get('dutyCycle',{}).get('minimumReadIntervalSeconds',7200)))
        due = slot and slot != state.get('slot') and now-state.get('lastRead',0)>=minimum
        result = {'runnerOnly':True,'runner':runner}
        if due:
            # Same legacy exclusion gate as source collection; shared Reader adds per-request pacing.
            legacy = directory/'.worker'
            legacy.mkdir(exist_ok=True)
            with (legacy/'lock').open('a') as lock:
                try:
                    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
                except BlockingIOError:
                    runner.update(healthy=False,historyStatus='legacy-reader-busy')
                else:
                    state.update(slot=slot,lastRead=now,historyStatus='running')
                    persist(state_path,state)  # reserve before dispatch; never auto retry failed read
                    try:
                        handle=str(config.get('readerAccount','')).lstrip('@').lower()
                        registrations=request('/api/runner/readers',{}).get('readers',[])
                        registration=next((r for r in registrations if str(r.get('handle','')).lstrip('@').lower()==handle),None)
                        if ((registration and (registration.get('status')!='verified' or registration.get('actualHandle')!=handle)) or (not registration and handle!='legacy_reader')):
                            raise RuntimeError('Reader verification pending')
                        # Enroll before the actual read; heartbeats/configuration remain read-only.
                        config['feedbackTargets'] = request('/api/runner/history-feedback-targets', {}).get('targets', [])
                        process = subprocess.run(reader_command(config),input=json.dumps({'config':config}),text=True,capture_output=True,timeout=1200,
                                                 env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin'})
                        if process.returncode:
                            raise RuntimeError('Public history read failed')
                        result = json.loads(process.stdout)
                        runner['historyStatus']='success'
                    except (OSError,subprocess.SubprocessError,ValueError,RuntimeError):
                        result={'accounts':[]}
                        runner.update(healthy=False,historyStatus='failed')
                    result['runner']=runner
        state.update(lastTick=now+time.monotonic()-operation_start,lastMonotonic=time.monotonic(),processId=os.getpid(),idleAt=idle,wakeAt=wake,collectorSlots=runner['collectorSlots'],historyStatus=runner.get('historyStatus',state.get('historyStatus')))
        persist(state_path,state)
        response = request('/api/runner/history',result)
        return {'status':runner.get('historyStatus','idle'),'response':response}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory',type=Path,required=True)
    parser.add_argument('--once',action='store_true')
    parser.add_argument('--stop',action='store_true')
    args=parser.parse_args()
    if args.stop:
        once(args.directory,stop=True)
        return
    try:
        while True:
            result=once(args.directory)
            print(json.dumps({'history':result['status']}),flush=True)
            if args.once:
                return
            time.sleep(30)
    finally:
        once(args.directory,stop=True)


if __name__=='__main__':
    main()
