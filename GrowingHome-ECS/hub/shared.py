"""GrowingHome shared ECS simulator. Only a logged-in user can reach the Hub."""
import asyncio
from contextlib import contextmanager
import hashlib
import hmac
import os
import re
import secrets
import sqlite3
import sys
import time
from pathlib import Path

from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, RedirectResponse

BASE = '/hub/'
ORIGIN = 'https://petgrowing.com'
COOKIE = '__Secure-growinghome'
DB = '/var/lib/growinghome/accounts.sqlite3'
TTL = 7 * 86400
WEB = Path(__file__).resolve().parent.parent / 'web'
PUBLIC = {'/static/'+x for x in ('style.css', 'accounts.css', 'accounts.js', 'icon.svg')}
USERNAME = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_-]{2,31}')
OK = {'ok': True}


@contextmanager
def database():
    con = sqlite3.connect(DB, timeout=5)
    con.row_factory = sqlite3.Row
    con.execute('PRAGMA foreign_keys=ON')
    try:
        with con:
            yield con
    finally:
        con.close()


def digest(password, salt):
    return hashlib.pbkdf2_hmac('sha256', password.encode(), salt, 600000)


def key(cookie):
    return hashlib.sha256(cookie.encode()).digest()


def init(password):
    if not 12 <= len(password) <= 128:
        raise ValueError('Invalid initial password')
    with database() as db:
        db.executescript("""
          CREATE TABLE IF NOT EXISTS members (
            id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE COLLATE NOCASE NOT NULL,
            salt BLOB NOT NULL, verifier BLOB NOT NULL, owner INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE IF NOT EXISTS sessions (
            hash BLOB PRIMARY KEY, member INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
            expiry INTEGER NOT NULL);
        """)
        if db.execute('SELECT 1 FROM members').fetchone():
            raise RuntimeError('Already initialized')
        salt = secrets.token_bytes(16)
        db.execute('INSERT INTO members(username,salt,verifier,owner) VALUES(?,?,?,1)',
                   ('growinghome', salt, digest(password, salt)))


def identity(sid):
    if not sid:
        return None
    with database() as db:
        return db.execute('SELECT m.* FROM members m JOIN sessions s ON m.id=s.member '
                          'WHERE s.hash=? AND s.expiry>?', (key(sid), time.time())).fetchone()


def err(msg, status=400):
    return JSONResponse({'error': msg}, status_code=status)


def describe(row):
    return {'username': row['username'], 'owner': bool(row['owner'])}


def account(path, method, data, sid, user):
    username = data.get('username', '')
    password = data.get('password', '')
    if not isinstance(username, str) or not isinstance(password, str) or len(password)>128:
        return err('请检查账号与密码格式')
    with database() as db:
        if (path, method) == ('login', 'POST'):
            row = db.execute('SELECT * FROM members WHERE username=?', (username,)).fetchone()
            candidate = digest(password, row['salt'] if row else bytes(16))
            if not row or not hmac.compare_digest(candidate, row['verifier']):
                return err('账号或密码有误', 401)
            fresh = secrets.token_urlsafe(32)
            db.execute('DELETE FROM sessions WHERE expiry<=? OR hash=?', (time.time(),key(sid)))
            saved = db.execute('INSERT INTO sessions SELECT ?, id, ? FROM members WHERE id=? AND verifier=?',
                               (key(fresh), int(time.time())+TTL, row['id'], row['verifier']))
            if not saved.rowcount:
                return err('账号已更新，请重新登录',401)
            res = JSONResponse(OK)
            res.set_cookie(COOKIE, fresh, max_age=TTL, path=BASE, secure=True, httponly=True, samesite='lax')
            return res
        if not user:
            return err('请先登录',401)
        if (path, method) == ('me', 'GET'):
            return JSONResponse(describe(user))
        if (path, method) == ('logout', 'POST'):
            db.execute('DELETE FROM sessions WHERE hash=?', (key(sid),))
            res = JSONResponse(OK)
            res.delete_cookie(COOKIE,path=BASE,secure=True,httponly=True,samesite='lax')
            return res
        if (path, method) == ('password', 'POST'):
            current = data.get('current','')
            if not isinstance(current,str) or len(current)>128 or not hmac.compare_digest(digest(current,user['salt']),user['verifier']):
                return err('原密码不正确',403)
            if not 12<=len(password)<=128 or password==current:
                return err('请使用不同的 12–128 位新密码')
            salt = secrets.token_bytes(16)
            changed = db.execute('UPDATE members SET salt=?,verifier=? WHERE id=? AND verifier=?',
                                 (salt,digest(password,salt),user['id'],user['verifier']))
            if not changed.rowcount:
                return err('账号已更新，请重新登录',401)
            db.execute('DELETE FROM sessions WHERE member=? AND hash<>?',(user['id'],key(sid)))
            return JSONResponse(OK)
        if not user['owner']:
            return err('只有所有者可管理成员',403)
        if (path, method) == ('users', 'GET'):
            return JSONResponse({'users':[describe(r) for r in db.execute(
                'SELECT username,owner FROM members ORDER BY owner DESC,id')]})
        if not USERNAME.fullmatch(username):
            return err('账号须为 3–32 位字母、数字、下划线或短横线，以字母或数字开头')
        if (path, method) == ('users', 'POST'):
            if not 12<=len(password)<=128:
                return err('密码须为 12–128 位')
            salt = secrets.token_bytes(16)
            try:
                db.execute('INSERT INTO members(username,salt,verifier) VALUES(?,?,?)',
                           (username,salt,digest(password,salt)))
            except sqlite3.IntegrityError:
                return err('该账号已存在',409)
            return JSONResponse(OK,201)
        if (path, method) == ('remove', 'POST'):
            if not db.execute('DELETE FROM members WHERE username=? AND owner=0',(username,)).rowcount:
                return err('找不到可移除的成员')
            return JSONResponse(OK)
        return err('没有此操作',404)


class SharedHub:
    def __init__(self, app):
        self.app = app
        self.limiter = asyncio.Semaphore(2)

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope,receive,send)
        req = Request(scope,receive)
        path = scope['path']
        if req.method not in ('GET','HEAD','POST'):
            res = err('不支持的操作',405)
        elif req.method=='POST' and (req.headers.get('origin')!=ORIGIN or
                                     req.headers.get('content-type','').split(';')[0].strip()!='application/json'):
            res = err('请从本站发起操作',403)
        elif path in PUBLIC and req.method in ('GET','HEAD'):
            res = FileResponse(WEB / path.split('/')[-1])
        else:
            sid = req.cookies.get(COOKIE,'')
            user = await asyncio.to_thread(identity,sid)
            if path=='/login':
                res = RedirectResponse(BASE,303) if user else FileResponse(WEB/'login.html')
            elif path.startswith('/account/'):
                data = {}
                if req.method=='POST':
                    try:
                        data = await req.json()
                    except ValueError:
                        data = None
                if not isinstance(data,dict):
                    res = err('请检查提交内容')
                else:
                    async with self.limiter:
                        res = await asyncio.to_thread(account,path[9:],req.method,data,sid,user)
            elif not user:
                res = RedirectResponse(BASE+'login',303) if path=='/' else err('请先登录',401)
            elif path.startswith('/api/tuya'):
                res = err('共享模拟缸不允许连接真实设备',403)
            else:
                clean = [(k,v) for k,v in scope['headers'] if k.lower() not in (b'authorization',b'cookie')]
                clean.append((b'authorization',b'Bearer '+os.environ['GH_ADMIN_TOKEN'].encode()))
                return await self.app(dict(scope,headers=clean),receive,send)
        return await res(scope,receive,send)


if __name__=='__main__':
    if sys.argv[1:]==['--init']:
        init(sys.stdin.readline().rstrip('\n'))
    else:
        import uvicorn
        from growinghome.config import load_config
        from growinghome.api import build_app
        from growinghome.app import Hub
        cfg=load_config('/etc/growinghome/config.yaml')
        assert cfg['simulation'] and not cfg['mqtt']['enabled'] and cfg['camera']['source']=='sim'
        assert cfg['auth']['admin_token'] and cfg['auth']['viewer_token']
        uvicorn.run(SharedHub(build_app(Hub(cfg))),host='127.0.0.1',port=18741,log_level='warning',access_log=False)
