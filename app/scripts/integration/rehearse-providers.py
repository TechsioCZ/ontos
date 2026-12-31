"""Run after rehearse-release.sh has installed OLD and migrated disposable PostgreSQL."""
import json
import os
import signal
import subprocess
from pathlib import Path

OLD = Path(os.environ['REHEARSAL_OLD'])
NEW = Path(os.environ['REHEARSAL_NEW'])
WORKER = 'scripts/integration/support/rehearsal-provider.spec.mts'


def delivery(root, owner, point, stop, calls, state=None):
    env = dict(os.environ, REHEARSAL_OWNER=owner, REHEARSAL_BOUNDARY=point,
               ULTRAMODERN_SOURCE_REVISION='workspace')
    if state is not None:
        env['REHEARSAL_STATE'] = state
    result = None
    with subprocess.Popen(['node', WORKER], cwd=root, env=env, stdout=subprocess.PIPE,
                          text=True) as child:
        try:
            for line in child.stdout:
                name, _, value = line.strip().partition('=')
                if name == 'state':
                    state = value
                elif name == 'accepted':
                    calls.append(json.loads(value))
                elif name == 'result':
                    result = value
                elif name == 'pause':
                    assert value == point and stop is not None
                    child.send_signal(stop)
                    break
            code = child.wait(timeout=20)
            assert state and (code == 0 if not stop else code == -stop or
                              (stop == signal.SIGTERM and code in (130, 143))), (owner, point, code)
            return state, result
        finally:
            if child.poll() is None:
                child.kill()


def scenario(owner, point, stop, twice):
    calls = []
    state, result = delivery(OLD, owner, point, stop, calls)
    assert len(calls) == int(point != 'before')
    if point == 'after':
        assert result == ('HANDED_OFF' if owner == 'mail' else 'ACKNOWLEDGED')
    for _ in range(2 if twice else 1):
        _, result = delivery(NEW, owner, 'resume', None, calls, state)
        if owner == 'mail':
            assert result == ('SKIPPED' if point == 'after' else 'PREPARED_CALL_UNRESOLVED'), result
        else:
            assert result == 'ACKNOWLEDGED', result
    # No deduplication for mail. Stripe accepts an exact replay under the same key only.
    if owner == 'payment':
        assert calls[0]['key'] and all(call == calls[0] for call in calls)
        assert len(calls) == (2 if point == 'during' else 1)
        effects = len({call['key'] for call in calls})
    else:
        effects = len(calls)
    assert effects == int(owner == 'payment' or point != 'before')
    print(owner, point, stop.name, 'twice' if twice else 'once', len(calls), effects, result, flush=True)


for subject in ('payment', 'mail'):
    for boundary in ('before', 'during', 'after'):
        scenario(subject, boundary, signal.SIGKILL, False)
    scenario(subject, 'during', signal.SIGTERM, False)
    scenario(subject, 'during', signal.SIGKILL, True)
