"""One reusable HTTPS connection per serial device reporter."""
from http.client import HTTPSConnection
from io import BytesIO
import re
import sys
from time import monotonic
from urllib import request
from urllib.error import HTTPError
from urllib.request import HTTPSHandler
from urllib.response import addinfourl


def report_opener(config, no_redirect, *, status=200):
    """Only an explicit report route opts this collector out of the system proxy."""
    if "report_interface" not in config:
        return request.build_opener(no_redirect, ReportHTTPSHandler(status=status))
    interface = config["report_interface"]
    if (sys.platform != "darwin" or not isinstance(interface, str)
            or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,15}", interface)):
        raise ValueError("report_interface requires a macOS network interface")
    return request.build_opener(request.ProxyHandler({}), no_redirect,
                                ReportHTTPSHandler(interface=interface, status=status))


class ReportHTTPSHandler(HTTPSHandler):
    """Avoid a fresh tunnel and TLS handshake per poll."""

    def __init__(self, *, interface=None, status=200):
        super().__init__()
        self.interface = interface
        self.status = status
        self.connection = None
        self.route = None
        self.last_reply = 0.0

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
        # An offline strip may outlive the server's keep-alive timeout.
        # Retire the idle socket before sending the first recovered sample.
        if self.route != route or monotonic() - self.last_reply >= 15:
            self.close()
        try:
            if self.connection is None:
                if self.interface is not None:
                    # Use the same pre-request failover and TLS checks as the video
                    # uploader. Ordinary reporters need no camera installation.
                    from unit_camera import InterfaceHTTPSConnection

                    self.connection = InterfaceHTTPSConnection(req.host, None, self.interface)
                else:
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
                if response.status != self.status:
                    raise HTTPError(req.full_url, response.status, "Report rejected", response.headers, None)
                # Consume one complete, bounded response before reusing the socket.
                data = response.read(1025)
                if len(data) > 1024 or response.length:
                    raise ValueError("Invalid report response length")
                result = addinfourl(BytesIO(data), response.headers, req.full_url, response.status)
                result.msg = response.reason  # type: ignore[attr-defined]  # Required by urllib's HTTPErrorProcessor.
                self.last_reply = monotonic()
                return result
        except Exception:
            # A lost reply may have contained a command. Never repeat this POST.
            self.close()
            raise
