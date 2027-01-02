"""Local address recovery for already paired unit collectors. No device commands."""
from contextlib import ExitStack
from ipaddress import IPv4Address, IPv4Interface, IPv4Network
import json
import logging
import re
import select
import socket
import subprocess
import sys
import time
from urllib.parse import urlsplit
import uuid
from xml.etree import ElementTree


PRIVATE = tuple(IPv4Network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
SOAP = "http://www.w3.org/2003/05/soap-envelope"
ADDRESSING = "http://schemas.xmlsoap.org/ws/2004/08/addressing"
DISCOVERY = "http://schemas.xmlsoap.org/ws/2005/04/discovery"
NS = {"s": SOAP, "a": ADDRESSING, "d": DISCOVERY}


def _system(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.DEVNULL, timeout=2)


def _interfaces():
    # A default route can point to a VPN. Only use a directly attached LAN
    # containing the original address, never a guessed /24 or global broadcast.
    if sys.platform == "darwin":
        output = _system("/sbin/ifconfig", "-a")
        for ip, mask in re.findall(r"\binet ([\d.]+) netmask (0x[0-9a-fA-F]+) broadcast ", output):
            yield IPv4Interface((ip, str(IPv4Address(int(mask, 16)))))
    elif sys.platform.startswith("linux"):
        output = _system("ip", "-o", "-4", "addr", "show", "scope", "global")
        for value in re.findall(r"\binet ([\d./]+) brd ", output):
            yield IPv4Interface(value)


def _peer(lan, address):
    ip = IPv4Address(address)
    return ip in lan.network and ip not in (lan.ip, lan.network.network_address, lan.network.broadcast_address)


def _local_interface(host):
    # DHCP may have given the *old* lease to this very collector. Only
    # exclude ourselves as a candidate for the new lease.
    old = IPv4Address(host)
    matches = [lan for lan in _interfaces()
               if any(lan.network.subnet_of(net) for net in PRIVATE)
               and old in lan.network and old not in (lan.network.network_address, lan.network.broadcast_address)]
    return matches[0] if len(matches) == 1 else None


def _messages(listeners, lan, seconds):
    deadline = time.monotonic() + seconds
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        ready, _, _ = select.select(listeners, [], [], remaining)
        if not ready:
            return
        for receiver in ready:
            data, (ip, _) = receiver.recvfrom(16385)
            if len(data) <= 16384 and _peer(lan, ip):
                yield ip, data


def _tuya_announcements(lan):
    # Use the same TinyTuya announcement protocol as the Hub. Supplying the
    # interface explicitly avoids choosing a virtual adapter on multi-homed Macs.
    import tinytuya
    from tinytuya.scanner import send_discovery_request

    with ExitStack() as stack:
        receivers = []
        for port in (tinytuya.UDPPORT, tinytuya.UDPPORTS, tinytuya.UDPPORTAPP):
            receiver = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
            receiver.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
            receiver.bind(("", port))
            receivers.append(receiver)
        sender = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
        sender.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sender.bind((str(lan.ip), 0))
        iface = {"socket": sender, "broadcast": str(lan.network.broadcast_address)}
        # The SDK logs interface addresses on a failed broadcast. Keep
        # diagnostics within this collector's redacted failure reporting.
        logger = logging.getLogger("tinytuya.scanner")
        previous = logger.disabled
        try:
            logger.disabled = True
            send_discovery_request({str(lan.ip): iface})
        finally:
            logger.disabled = previous
        for peer, data in _messages(receivers, lan, 4):
            try:
                record = json.loads(tinytuya.decrypt_udp(data))
            except Exception:
                # The SDK can raise multiple errors for unrelated UDP traffic.
                continue
            if isinstance(record, dict) and record.get("ip") == peer and str(record.get("version")) == "3.5":
                yield peer, record.get("gwId")


def rediscover_tuya(config):
    """An address hint only. The collector authenticates it with a fresh read."""
    if str(config.get("version")) != "3.5" or not config.get("device_id"):
        return None
    lan = _local_interface(config["ip"])
    if not lan:
        return None
    matches = {ip for ip, device in _tuya_announcements(lan) if device == config["device_id"]}
    return matches.pop() if len(matches) == 1 else None


def _camera_ids(data, peer, request_id):
    # Only accept the small UTF-8 SOAP response to our own request. Never
    # follow links or copy the host, credentials or port from an announcement.
    if b"<!" in data or b"\x00" in data:
        return
    try:
        root = ElementTree.fromstring(data.decode("utf-8"))
    except (ElementTree.ParseError, UnicodeError):
        return
    if root.tag != f"{{{SOAP}}}Envelope" or root.findtext("s:Header/a:RelatesTo", "", NS) != request_id:
        return
    for entry in root.findall("s:Body/d:ProbeMatches/d:ProbeMatch", NS):
        endpoint = entry.findtext("a:EndpointReference/a:Address", "", NS).strip().lower()
        addresses = entry.findtext("d:XAddrs", "", NS).split()
        if not re.fullmatch(r"(?:urn:)?uuid:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", endpoint):
            continue
        if any(re.fullmatch(r"https?://" + re.escape(peer) + r"(?::\d+)?/onvif/device_service/?", url)
               for url in addresses):
            yield endpoint.split(":")[-1]


def _cameras(lan, paired_uuid=None):
    request_id = f"uuid:{uuid.uuid4()}"
    envelope = f"""<s:Envelope xmlns:s="{SOAP}" xmlns:a="{ADDRESSING}" xmlns:d="{DISCOVERY}"
        xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
        <s:Header><a:MessageID>{request_id}</a:MessageID>
        <a:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</a:To>
        <a:Action>{DISCOVERY}/Probe</a:Action></s:Header>
        <s:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></s:Body>
        </s:Envelope>"""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sender:
        sender.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(str(lan.ip)))
        sender.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 1)
        sender.bind((str(lan.ip), 0))
        # Retransmit the same probe on a missed reply during reconnection.
        # A match stops retries, but a different host may still claim this
        # UUID, so listen for the entire original two-second window.
        packet = envelope.encode()
        started = time.monotonic()
        matched = False
        windows = (.5, 1.1, 2) if paired_uuid else (2,)
        for until in windows:
            deadline = started + until
            if not matched and time.monotonic() < deadline:
                sender.sendto(packet, ("239.255.255.250", 3702))
            for ip, data in _messages([sender], lan, deadline - time.monotonic()):
                for endpoint in _camera_ids(data, ip, request_id):
                    if endpoint == paired_uuid:
                        matched = True
                    yield ip, endpoint


def _hardware_address(ip):
    if sys.platform == "darwin":
        output = _system("/usr/sbin/arp", "-n", ip)
    else:
        output = _system("ip", "neigh", "show", "to", ip)
    matches = re.findall(r"\b(?:at|lladdr) ((?:[0-9a-fA-F]{1,2}:){5}[0-9a-fA-F]{1,2})\b", output)
    if len(matches) != 1:
        return None
    parts = matches[0].lower().split(":")
    if int(parts[0], 16) & 1 or not any(int(p, 16) for p in parts):
        return None
    return ":".join(p.zfill(2) for p in parts)


def _camera_lan(config):
    url = urlsplit(config["rtsp"])
    if url.scheme != "rtsp" or not url.hostname:
        raise ValueError("Expected a paired RTSP source")
    return url, _local_interface(url.hostname)


def camera_identity(config):
    """Enrollment only, at the operator-confirmed address of a working stream."""
    url, lan = _camera_lan(config)
    if not lan:
        return None
    ids = {endpoint for ip, endpoint in _cameras(lan) if ip == url.hostname}
    if len(ids) == 1:
        mac = _hardware_address(url.hostname)
        if mac:
            return {"uuid": ids.pop(), "mac": mac}
    return None


def camera_address_current(config):
    """Fast path for reopening a stream after a change in encoding quality."""
    url, lan = _camera_lan(config)
    mac = config["camera_identity"]["mac"]
    return bool(mac and lan and _peer(lan, url.hostname) and _hardware_address(url.hostname) == mac)


def rediscover_camera(config):
    """Require both the paired ONVIF endpoint and hardware address before RTSP."""
    identity = config.get("camera_identity")
    if not isinstance(identity, dict) or not identity.get("mac") or not identity.get("uuid"):
        return None
    url, lan = _camera_lan(config)
    if not lan:
        return None
    matches = {ip for ip, endpoint in _cameras(lan, identity["uuid"]) if endpoint == identity["uuid"]}
    if len(matches) != 1:
        return None
    ip = matches.pop()
    # On a cold start, the neighbor cache may still be empty. Establish
    # reachability to the matching endpoint without sending credentials.
    try:
        mac = _hardware_address(ip)
    except subprocess.CalledProcessError:
        mac = None
    if not mac:
        with socket.create_connection((ip, url.port or 554), timeout=1):
            mac = _hardware_address(ip)
    if mac != identity["mac"]:
        return None
    userinfo, sep, hostport = url.netloc.rpartition("@")
    _, colon, port = hostport.partition(":")
    return url._replace(netloc=userinfo + sep + ip + colon + port).geturl()
