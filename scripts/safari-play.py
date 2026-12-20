"""Replay against an isolated Safari automation tab. Does not change Safari settings."""
import json
import subprocess
import sys
import time
from urllib.parse import urlparse

origin = (sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8787').rstrip('/')
if urlparse(origin).hostname not in ('localhost', '127.0.0.1', 'tools.monroes.space'):
    raise ValueError('Use a local build or tools.monroes.space')

driver = subprocess.Popen(['/usr/bin/safaridriver', '--mcp'], text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE)
sequence = 0


def rpc(method, params, notify=False):
    global sequence
    sequence += 1
    packet = dict(jsonrpc='2.0', method=method, params=params)
    if not notify:
        packet['id'] = sequence
    print(json.dumps(packet), file=driver.stdin, flush=True)
    if not notify:
        for line in driver.stdout:
            reply = json.loads(line)
            if reply.get('id') == sequence:
                if 'error' in reply:
                    raise RuntimeError(reply['error'])
                return reply['result']
        raise RuntimeError('Safari disconnected')


def call(name, **kwargs):
    result = rpc('tools/call', dict(name=name, arguments=kwargs))
    text = result['content'][0]['text']
    if result.get('isError'):
        raise RuntimeError(text[:500])
    return json.loads(text)


def js(code):
    return call('evaluate_javascript', expression=code)


def wait_for(expression, timeout=28):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if js('return Boolean(' + expression + ')'):
            return
        time.sleep(.3)
    raise RuntimeError(expression + ': ' + js('return document.body.innerText.slice(-300)'))


def click(label):
    button = "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===" + json.dumps(label) + "&&!b.disabled&&b.getClientRects().length)"
    # A narrow automation window gets the phone layout, which starts with the controls folded away.
    js("const t=document.querySelector('.play-shell.mobile-hud-collapsed [data-action=toggle-hud]');"
       "if(t&&t.getClientRects().length)t.click()")
    wait_for(button)
    js(button + '.click()')


def checkpoint(label):
    print(label, js("return document.body.innerText.split('\\n').slice(-1)[0]"), flush=True)


handle = None
try:
    rpc('initialize', dict(protocolVersion='2025-06-18', capabilities={},
                           clientInfo=dict(name='Play smoke', version='1')))
    rpc('notifications/initialized', {}, True)
    handle = call('create_tab', url=origin+'/play')['handle']
    wait_for("document.body.innerText.includes('120k splats') && /[1-9]\\d* fps/i.test(document.body.innerText)")
    checkpoint('Stage')
    js('window.playBlocked = []; document.addEventListener("securitypolicyviolation", e=>window.playBlocked.push(e.violatedDirective))')
    click('Drop Silk')
    wait_for("document.body.innerText.includes('5 bodies')")
    checkpoint('Silk')
    if '--stage-only' not in sys.argv:
        for name, action in [('Cloth', 'Curtain'), ('Squish', 'Rubber'), ('Stage', 'Shell Wire')]:
            click(name)
            click(action)
            time.sleep(1.5)
            wait_for("/[1-9]\\d* fps/i.test(document.body.innerText)")
            checkpoint(name)
            if name == 'Squish':
                click('Bounce')
            if name == 'Cloth':
                click('Gust')
            if '--pictures' in sys.argv:
                rpc('tools/call',dict(name='screenshot',arguments={'savePath':'/tmp/nedo-'+name+'.png'}))
        js("document.querySelector('[data-route=colliders]').click()")
        wait_for("document.body.innerText.includes('triangles')")
        click('Box')
        click('Undo')
        click('Redo')
        click('Save to Tray')
        wait_for("document.querySelector('[data-tray-count]').textContent==='1'")
        js("document.querySelector('[data-route=play]').click()")
        wait_for("document.body.innerText.includes('120k splats')")
        click('Tray Colliders')
        wait_for("document.body.innerText.includes('3 colliders')")
        checkpoint('Tray')
        js("document.querySelector('[data-route=flight]').click()")
        wait_for("document.body.innerText.includes('120k splats')")
        js("document.querySelector('[data-use-tray-colliders]').click()")
        wait_for("document.body.innerText.includes('3 colliders')")
        print('Flight: 3 colliders')
        if js('return window.playBlocked'):
            raise RuntimeError('CSP violation')
    errors = [m['text'][:180] for m in call('browser_console_messages', limit=100) if m['level']=='error']
    if errors:
        raise RuntimeError(errors[:4])
    print('PASS')
finally:
    try:
        if handle:
            rpc('tools/call',dict(name='close_tab',arguments=dict(handle=handle)))
    finally:
        driver.stdin.close()
        try:
            driver.wait(timeout=3)
        except subprocess.TimeoutExpired:
            driver.terminate()
            driver.wait(timeout=5)
