import json
import subprocess
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from runner import Cli, CliFailure, run, run_profile
from writer_profiles import canonical, linux_user

class Tests(unittest.TestCase):
    def test_native_executable_env_only(self):
        calls=[]
        def execute(args, **kw):
            calls.append((args,kw))
            return subprocess.CompletedProcess(args,0,json.dumps({'ok': True, 'data': {'user': {'id':'42','username':'main_publisher'}}}), '')
        cli=Cli({'X_WRITER_SESSION':json.dumps({'auth_token':'fixture','ct0':'fixture2'})},execute)
        self.assertEqual(cli.whoami()['id'],'42')
        self.assertEqual(calls[0][0],['twitter','whoami','--json'])
        self.assertNotIn('X_WRITER_SESSION',calls[0][1]['env'])
        self.assertEqual(calls[0][1]['env']['TWITTER_AUTH_TOKEN'],'fixture')
    def test_missing_session_does_not_fallback(self):
        with self.assertRaises(RuntimeError): Cli({})
    def test_denial_never_retries(self):
        calls=[]
        def execute(args,**kw):
            calls.append(args)
            return subprocess.CompletedProcess(args,1,'{"ok":false}','401 secret')
        with self.assertRaisesRegex(RuntimeError,'stopped'): Cli({'X_WRITER_SESSION':'{"auth_token":"f","ct0":"g"}'},execute).whoami()
        self.assertEqual(len(calls),1)
    def test_unknown_send_receipt_no_retry(self):
        calls=[]
        class Fake:
            def whoami(self):return {'id':'42','username':'main_publisher'}
            def reply(self,t):raise RuntimeError('unknown')
        def api(action,body):
            calls.append((action,body))
            return {'prepare':{'generation':'g','expected':Fake().whoami()},'verified':{},'cycle':{'generation':'g','boundary':'b','rootIds':[],'expected':Fake().whoami()},'ingest':{'task':{'id':'t','lease':'l'}},'authorize':{},'receipt':{}}[action]
        with self.assertRaises(RuntimeError):run(api,Fake(),True)
        self.assertIn(('receipt',{'id':'t','lease':'l'}),calls)
        self.assertEqual(calls[-1],('failed',{'generation':'g','reason':'transient'}))
    def test_reply_arguments_and_receipt(self):
        calls=[]
        def execute(args,**kw):
            calls.append(args);return subprocess.CompletedProcess(args,0,'{"ok":true,"data":{"action":"reply","id":"999","replyTo":"123"}}','')
        cli=Cli({'X_WRITER_SESSION':'{"auth_token":"f","ct0":"g"}'},execute)
        self.assertEqual(cli.reply({'inboundId':'123','text':'hello','expiresAt':time.time()*1000+10000}),'999')
        self.assertEqual(calls[0],['twitter','reply','123','hello','--json'])

    def test_native_profiles_use_separate_users_and_clean_env(self):
        for handle, name in [('main_publisher','xwriter'), ('archived_account','xwriter_archived_account'), ('new_writer',linux_user('new_writer'))]:
            calls=[]
            def execute(args, **kw):
                calls.append((args,kw))
                return subprocess.CompletedProcess(args,0,json.dumps({'data':{'user':{'id':'42','username':handle}}}), '')
            with patch('runner.pwd.getpwnam', return_value=SimpleNamespace(pw_dir='/home/'+name)), patch('runner.pwd.getpwuid', return_value=SimpleNamespace(pw_name='agent')):
                cli=Cli({'RUNNER_TOKEN':'private','PLATFORM_URL':'private','X_WRITER_SESSION':'private','TWITTER_AUTH_TOKEN':'private'},execute,os_user=name,handle=handle)
                self.assertEqual(cli.whoami(),{'id':'42','username':handle})
            args,kw=calls[0]
            self.assertEqual(args[:8],['sudo','-n','runuser','-u',name,'--','env','-i'])
            self.assertIn('HOME=/home/'+name,args)
            self.assertIn('TWITTER_BROWSER=firefox',args)
            self.assertEqual(args[-3:],['twitter','whoami','--json'])
            self.assertNotIn('private',json.dumps(calls))
            self.assertEqual(set(kw['env']),{'PATH','LANG'})

    def test_profiles_are_stable_distinct_and_exclude_reader(self):
        self.assertEqual(canonical('@New_Writer'), 'new_writer')
        self.assertEqual(linux_user('@New_Writer'), linux_user('new_writer'))
        self.assertNotEqual(linux_user('new_writer'), linux_user('other_writer'))
        self.assertRegex(linux_user('new_writer'), r'^xw_[a-f0-9]{16}$')
        for handle in ['legacy_reader', '@legacy_reader', '../other', '', 'a'*16]:
            with self.assertRaises(ValueError): linux_user(handle)
            with self.assertRaises(RuntimeError): Cli({}, handle=handle)

    def test_social_originals_empty_roots_still_ingests(self):
        calls=[]
        class Fake:
            handle='new_writer'
            def whoami(self): return {'id':'42','username':self.handle}
            def thread(self,root): raise AssertionError('No thread reads for originals')
        def api(action,body):
            calls.append((action,body))
            return {'prepare':{'generation':'g','expected':Fake().whoami()},
                    'cycle':{'generation':'g','boundary':'b','rootIds':[],'expected':Fake().whoami()},
                    'ingest':{}}.get(action,{})
        run(api,Fake(),True)
        self.assertEqual([action for action,_ in calls], ['prepare','verified','cycle','ingest'])
        self.assertEqual(calls[-1][1]['threads'], [])

    def test_native_same_user_needs_no_sudo(self):
        with patch('runner.pwd.getpwnam', return_value=SimpleNamespace(pw_dir='/home/xwriter')), patch('runner.pwd.getpwuid', return_value=SimpleNamespace(pw_name='xwriter')):
            cli=Cli({},os_user='xwriter')
        self.assertEqual(cli.prefix[:2],['env','-i'])

    def test_profile_handle_mismatch_rejected(self):
        with self.assertRaisesRegex(RuntimeError,'profile mismatch'):
            Cli({},os_user='xwriter',handle='archived_account')

    def test_search_uses_handle_not_account_id(self):
        cli=Cli({'X_WRITER_SESSION':'{"auth_token":"f","ct0":"g"}'},handle='archived_account')
        calls=[]
        cli.command=lambda *args: calls.append(args) or []
        cli.thread('123')
        self.assertEqual(calls[0],('search','conversation_id:123 filter:replies','--to','archived_account','--type','latest','--max','100'))

    def scenario(self, live=True, user=None, second_user=None, expected=None, active=True):
        events=[]
        valid={'id':'42','username':'archived_account'}
        class Fake:
            handle='archived_account'
            def whoami(self):
                events.append(('whoami',{}))
                return (second_user if len([e for e in events if e[0]=='whoami'])>1 else user) or valid
            def thread(self,root):
                events.append(('thread',root))
                return {'rootId':root}
            def reply(self,task):
                events.append(('reply',task))
                return '999'
        def api(action,body):
            events.append((action,body))
            return {'prepare':{'generation':'g','expected':expected or valid,'active':active},
                    'cycle':{'generation':'g','boundary':'b','rootIds':['123'],'expected':valid},
                    'ingest':{'task':{'id':'t','lease':'l'}},'authorize':{'authorized':True}}.get(action,{})
        return events,lambda:run(api,Fake(),live)

    def test_verification_only_never_reads_or_publishes(self):
        events,go=self.scenario(live=False)
        go()
        self.assertEqual([e[0] for e in events],['prepare','whoami','verified'])

    def test_inactive_workflow_never_reads_or_publishes(self):
        events,go=self.scenario(active=False)
        go()
        self.assertEqual([e[0] for e in events],['prepare','whoami','verified'])

    def test_expected_handle_and_id_required(self):
        for user in [{'id':'43','username':'archived_account'}, {'id':'42','username':'main_publisher'}, {'id':None,'username':'archived_account'}]:
            events,go=self.scenario(user=user)
            with self.assertRaisesRegex(RuntimeError,'identity-mismatch'):go()
            self.assertEqual([e[0] for e in events],['prepare','whoami','failed'])

    def test_identity_rechecked_before_authorize_and_write(self):
        events,go=self.scenario(second_user={'id':'43','username':'archived_account'})
        with self.assertRaisesRegex(RuntimeError,'identity-mismatch'):go()
        self.assertNotIn('authorize',[e[0] for e in events])
        self.assertNotIn('reply',[e[0] for e in events])

    def test_live_requires_authorize_before_publish(self):
        events,go=self.scenario()
        go()
        self.assertEqual([e[0] for e in events],['prepare','whoami','verified','cycle','thread','ingest','whoami','authorize','reply','receipt'])

    def test_run_profile_verifies_normal_profile_without_session(self):
        def api(action,body):
            return {'generation':'g','expected':{'id':'42','username':'archived_account'}} if action=='prepare' else {}
        def execute(args,**kw):
            return subprocess.CompletedProcess(args,0,'{"data":{"user":{"id":"42","username":"archived_account"}}}','')
        with patch('runner.pwd.getpwnam', return_value=SimpleNamespace(pw_dir='/home/xwriter_archived_account')), patch('runner.pwd.getpwuid', return_value=SimpleNamespace(pw_name='agent')):
            run_profile(api,os_user='xwriter_archived_account',handle='archived_account',execute=execute,environment={})

    def test_transient_network_failure_reports_reason_without_retry(self):
        calls=[]
        def execute(args, **kw):
            raise subprocess.TimeoutExpired(args, 45)
        cli=Cli({'X_WRITER_SESSION':'{"auth_token":"f","ct0":"g"}'},execute)
        def api(action, body):
            calls.append((action, body))
            return {'generation':'g','expected':{'id':'42','username':'main_publisher'}} if action=='prepare' else {}
        with self.assertRaises(CliFailure): run(api,cli,True)
        self.assertEqual(calls[-1], ('failed',{'generation':'g','reason':'transient'}))
        self.assertEqual([a for a,_ in calls], ['prepare','failed'])

    def test_explicit_restrictions_are_sanitized_and_permanent(self):
        for output, reason in [('401 secret authentication cookie','authentication-required'), ('account suspended secret','account-restricted'), ('HTTP 429 rate limit','transient'), ('503 upstream gateway','transient')]:
            def execute(args, **kw): return subprocess.CompletedProcess(args,1,'{"ok":false}',output)
            cli=Cli({'X_WRITER_SESSION':'{"auth_token":"f","ct0":"g"}'},execute)
            with self.assertRaises(CliFailure) as error: cli.whoami()
            self.assertEqual(error.exception.reason, reason)
            self.assertNotIn('secret', str(error.exception))

    def test_platform_conflict_keeps_pause_without_failed_report(self):
        import urllib.error
        calls=[]
        class Fake:
            def whoami(self):return {'id':'42','username':'main_publisher'}
        def api(action,body):
            calls.append(action)
            if action=='cycle': raise urllib.error.HTTPError('https://fixture',409,'paused',{},None)
            return {'generation':'g','expected':Fake().whoami()} if action=='prepare' else {}
        with self.assertRaises(urllib.error.HTTPError):run(api,Fake(),True)
        self.assertNotIn('failed',calls)

    def test_identity_failure_reports_permanent_reason(self):
        events,go=self.scenario(user={'id':'43','username':'archived_account'})
        with self.assertRaises(CliFailure):go()
        self.assertEqual(events[-1],('failed',{'generation':'g','reason':'identity-mismatch'}))

    def test_receipt_timeout_never_repeats_reply(self):
        events=[]
        class Fake:
            def whoami(self):return {'id':'42','username':'main_publisher'}
            def reply(self,task):events.append(('reply',{}));return '999'
        def api(action,body):
            events.append((action,body))
            if action=='receipt':raise TimeoutError()
            return {'prepare':{'generation':'g','expected':Fake().whoami()},'cycle':{'generation':'g','boundary':'b','rootIds':[],'expected':Fake().whoami()},'ingest':{'task':{'id':'t','lease':'l'}}}.get(action,{})
        with self.assertRaises(TimeoutError):run(api,Fake(),True)
        self.assertEqual(len([a for a,_ in events if a=='reply']),1)
        self.assertEqual([b for a,b in events if a=='receipt'],[{'id':'t','lease':'l','publishedId':'999'}])

    def test_urlerror_reason_is_sanitized_to_fixed_code(self):
        import urllib.error
        events=[]
        class Fake:
            def whoami(self):raise urllib.error.URLError(OSError('private network detail'))
        def api(action,body):
            events.append((action,body))
            return {'generation':'g','expected':{'id':'42','username':'main_publisher'}} if action=='prepare' else {}
        with self.assertRaises(urllib.error.URLError):run(api,Fake(),True)
        self.assertEqual(events[-1],('failed',{'generation':'g','reason':'transient'}))
