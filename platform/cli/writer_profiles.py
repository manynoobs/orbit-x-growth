"""Stable isolated Linux profiles for bound writer handles."""
import hashlib
import re

# Preserve the homes that already contain these accounts' native sessions.
LEGACY_USERS = {'main_publisher': 'xwriter', 'archived_account': 'xwriter_archived_account'}


def canonical(handle):
    handle = str(handle).removeprefix('@').lower()
    if not re.fullmatch(r'[a-z0-9_]{1,15}', handle) or handle == 'legacy_reader':
        raise ValueError('Invalid writer identity')
    return handle


def linux_user(handle):
    handle = canonical(handle)
    return LEGACY_USERS.get(handle) or 'xw_' + hashlib.sha256(handle.encode()).hexdigest()[:16]
