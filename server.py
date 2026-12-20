#!/usr/bin/env python3
"""
BMMC Multi-Threaded Smart Offline Server (inside ./main/server.py)
Supports HTTP Range requests so the browser can stream PMTiles archives.
"""

import os
import sys
import json
import urllib.parse
from http.server import SimpleHTTPRequestHandler

try:
    from http.server import ThreadingHTTPServer as BaseServer
except ImportError:
    from socketserver import ThreadingMixIn
    from http.server import HTTPServer
    class BaseServer(ThreadingMixIn, HTTPServer):
        daemon_threads = True

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(PROJECT_ROOT)

MEDIA_MAP = {}
media_map_path = os.path.join(PROJECT_ROOT, 'data', 'media_map.json')
if os.path.exists(media_map_path):
    try:
        with open(media_map_path, 'r', encoding='utf-8') as f:
            MEDIA_MAP = json.load(f)
    except Exception:
        pass

class BMMCSmartRequestHandler(SimpleHTTPRequestHandler):
    def handle(self):
        try:
            super().handle()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            pass

    def _safe_under_root(self, candidate):
        """Resolve candidate and ensure it stays inside PROJECT_ROOT (no path escape)."""
        try:
            root = os.path.realpath(PROJECT_ROOT)
            resolved = os.path.realpath(candidate)
            if resolved == root or resolved.startswith(root + os.sep):
                return resolved
        except OSError:
            pass
        return None

    def _media_map_target(self, key):
        rel = MEDIA_MAP.get(key)
        if not rel or not isinstance(rel, str):
            return None
        # Reject absolute / UNC / drive paths and normalize away .. segments
        cleaned = rel.replace('\\', '/').lstrip('/')
        if cleaned.startswith(('..', '~')) or ':' in cleaned.split('/', 1)[0]:
            return None
        parts = [p for p in cleaned.split('/') if p and p != '.']
        if any(p == '..' for p in parts):
            return None
        return self._safe_under_root(os.path.join(PROJECT_ROOT, *parts))

    def translate_path(self, path):
        clean_path = urllib.parse.unquote(path)
        orig_path = super().translate_path(clean_path)
        # Always constrain the resolved path to the project root
        safe_orig = self._safe_under_root(orig_path)
        if safe_orig is None:
            return os.path.join(PROJECT_ROOT, '__forbidden__')
        if os.path.exists(safe_orig):
            return safe_orig

        base, ext = os.path.splitext(safe_orig)
        if ext.lower() in ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.glb', '.mp3', '.pdf', '.docx', '.svg', '.mp4', '.mov', '.webm']:
            for alt_ext in ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.svg', '.mp4', '.mov', '.webm']:
                check_path = self._safe_under_root(base + alt_ext)
                if check_path and os.path.exists(check_path) and os.path.isfile(check_path):
                    return check_path

        filename = os.path.basename(safe_orig)
        target = self._media_map_target(filename)
        if target and os.path.exists(target):
            return target

        base_no_ext, _ = os.path.splitext(filename)
        target = self._media_map_target(base_no_ext)
        if target and os.path.exists(target):
            return target

        return safe_orig

    def end_headers(self):
        # Reflect only loopback Origins (pages opened as localhost or 127.0.0.1)
        origin = (self.headers.get('Origin') or '').strip()
        port = str(self.server.server_address[1])
        allowed = {f'http://127.0.0.1:{port}', f'http://localhost:{port}'}
        if origin in allowed:
            self.send_header('Access-Control-Allow-Origin', origin)
            self.send_header('Vary', 'Origin')
        self.send_header('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range, Content-Length')
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Cache-Control', 'no-cache, must-revalidate')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'strict-origin-when-cross-origin')
        super().end_headers()

    def send_head(self):
        """Serve files with HTTP Range support (needed for PMTiles)."""
        path = self.translate_path(self.path)
        if os.path.isdir(path):
            return super().send_head()
        if not os.path.isfile(path):
            self.send_error(404, "File not found")
            return None

        ctype = self.guess_type(path)
        try:
            f = open(path, 'rb')
        except OSError:
            self.send_error(404, "File not found")
            return None

        try:
            fs = os.fstat(f.fileno())
            size = fs.st_size
            range_header = self.headers.get('Range')

            if range_header and range_header.startswith('bytes='):
                try:
                    units, rng = range_header.split('=', 1)
                    if units.strip() != 'bytes':
                        raise ValueError('unsupported units')
                    start_s, _, end_s = rng.strip().partition('-')
                    if start_s == '' and end_s == '':
                        raise ValueError('empty range')
                    if start_s == '':
                        length = int(end_s)
                        if length < 0:
                            raise ValueError('bad suffix')
                        start = max(0, size - length)
                        end = size - 1
                    else:
                        start = int(start_s)
                        end = int(end_s) if end_s else size - 1
                    if start < 0 or end < start or start >= size:
                        f.close()
                        self.send_error(416, "Requested Range Not Satisfiable")
                        self.send_header('Content-Range', f'bytes */{size}')
                        self.end_headers()
                        return None
                    end = min(end, size - 1)
                    length = end - start + 1
                    f.seek(start)
                    self.send_response(206)
                    self.send_header('Content-Type', ctype)
                    self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
                    self.send_header('Content-Length', str(length))
                    self.send_header('Last-Modified', self.date_time_string(fs.st_mtime))
                    self.end_headers()
                    return _RangedFile(f, length)
                except ValueError:
                    f.seek(0)

            self.send_response(200)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(size))
            self.send_header('Last-Modified', self.date_time_string(fs.st_mtime))
            self.end_headers()
            return f
        except Exception:
            f.close()
            raise


class _RangedFile:
    """File-like object that yields at most `remaining` bytes to copyfile()."""

    def __init__(self, fileobj, remaining):
        self._f = fileobj
        self._remaining = remaining

    def read(self, n=-1):
        if self._remaining <= 0:
            return b''
        if n is None or n < 0:
            n = self._remaining
        else:
            n = min(n, self._remaining)
        data = self._f.read(n)
        self._remaining -= len(data)
        return data

    def close(self):
        self._f.close()


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
    # Default to loopback so plaintext Whānau data is not shared on the LAN.
    # Pass --lan as a second arg only when you intentionally need LAN access.
    bind_host = '0.0.0.0' if '--lan' in sys.argv[2:] else '127.0.0.1'
    where = f'http://127.0.0.1:{port}' if bind_host == '127.0.0.1' else f'http://0.0.0.0:{port} (LAN)'
    print(f"Starting BMMC Smart Server on {where} (serving {PROJECT_ROOT}) ...")
    if bind_host == '0.0.0.0':
        print("WARNING: listening on all interfaces — Whānau plaintext data is reachable on your LAN.")
    httpd = BaseServer((bind_host, port), BMMCSmartRequestHandler)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nServer stopped.")
