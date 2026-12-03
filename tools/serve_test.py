#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""HTTP server phục vụ thư mục site + nhận POST (kết quả test, ảnh do trình duyệt dựng).

Dùng cho kiểm thử cục bộ:
    python tools\\serve_test.py 8765

Endpoint:
    GET  /...                 -> phục vụ tệp trong site/
    POST /result             -> lưu JSON kết quả vào site/_testdata/result.json
    POST /upload/<ten>       -> lưu ảnh/tệp tải lên vào site/_testdata/upload/<ten>
"""
import json
import os
import sys
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SITE = os.path.join(ROOT, 'site')
UPLOAD = os.path.join(SITE, '_testdata', 'upload')
RESULT = os.path.join(SITE, '_testdata', 'result.json')

os.makedirs(UPLOAD, exist_ok=True)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=SITE, **kw)

    def translate_path(self, path):
        # duong dan /ws/... -> phuc vu tu thu muc goc workspace
        if path.startswith('/ws/'):
            path = path[4:]
            return os.path.join(ROOT, path.lstrip('/').replace('/', os.sep))
        return super().translate_path(path)

    def end_headers(self):
        # khong cho trinh duyet cache -> moi lan sua deu thay doi ngay
        self.send_header('Cache-Control', 'no-store, must-revalidate')
        self.send_header('Pragma', 'no-cache')
        super().end_headers()

    def log_message(self, fmt, *args):
        sys.stderr.write('[serve] %s\n' % (fmt % args))

    def _send(self, code, body, ctype='application/json'):
        data = body if isinstance(body, bytes) else body.encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self._send(204, b'', 'text/plain')

    def do_POST(self):
        length = int(self.headers.get('Content-Length', '0'))
        data = self.rfile.read(length) if length else b''
        if self.path == '/result':
            with open(RESULT, 'wb') as f:
                f.write(data)
            self._send(200, json.dumps({'ok': True, 'bytes': len(data)}))
            return
        if self.path.startswith('/upload/'):
            name = os.path.basename(self.path[len('/upload/'):])
            target = os.path.join(UPLOAD, name)
            with open(target, 'wb') as f:
                f.write(data)
            self._send(200, json.dumps({'ok': True, 'file': target, 'bytes': len(data)}))
            return
        self._send(404, json.dumps({'ok': False, 'error': 'duong dan khong hop le'}))


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    srv = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    print('serving %s on http://127.0.0.1:%d' % (SITE, port))
    sys.stdout.flush()
    srv.serve_forever()


if __name__ == '__main__':
    main()
