"""One reusable HTTPS connection per serial device reporter."""
from http.client import HTTPSConnection
from io import BytesIO
from urllib.error import HTTPError
from urllib.request import HTTPSHandler
from urllib.response import addinfourl


class ReportHTTPSHandler(HTTPSHandler):
    """Keep urllib's proxy selection, but avoid a fresh tunnel and TLS handshake per poll."""

    def __init__(self):
        super().__init__()
        self.connection = None
        self.route = None

    def close(self):
        if self.connection is not None:
            self.connection.close()
            self.connection = None

    def https_open(self, req):
        # ProxyHandler has already applied proxy_bypass and set the CONNECT
        # destination. Never send proxy credentials to the device API.
        headers = {key.title(): value for key, value in req.header_items()}
        auth = headers.pop("Proxy-Authorization", None)
        tunnel = req._tunnel_host
        route = (req.host, tunnel, auth)
        if self.route != route:
            self.close()
        try:
            if self.connection is None:
                self.connection = HTTPSConnection(req.host, timeout=min(5, req.timeout))
                self.route = route
                if tunnel:
                    self.connection.set_tunnel(tunnel, headers={"Proxy-Authorization": auth} if auth else {})
            connection = self.connection
            if connection.sock is None:
                connection.timeout = min(5, req.timeout)
                connection.connect()
            # A recovery poll has a shorter response timeout than an idle wait.
            connection.timeout = req.timeout
            connection.sock.settimeout(req.timeout)
            connection.request(req.get_method(), req.selector, req.data, headers)
            with connection.getresponse() as response:
                if response.status != 200:
                    raise HTTPError(req.full_url, response.status, "Report rejected", response.headers, None)
                # Consume one complete, bounded response before reusing the socket.
                data = response.read(1025)
                if len(data) > 1024 or response.length:
                    raise ValueError("Invalid report response length")
                result = addinfourl(BytesIO(data), response.headers, req.full_url, 200)
                result.msg = "OK"
                return result
        except Exception:
            # A lost reply may have contained a command. Never repeat this POST.
            self.close()
            raise
