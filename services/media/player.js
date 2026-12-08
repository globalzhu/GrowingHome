// The fragment carries a short-lived seat grant. It is removed before negotiation.
const grant = location.hash.slice(1),
  zh = navigator.language.startsWith("zh");
history.replaceState(null, "", location.pathname);
const video = document.querySelector("video"),
  status = document.querySelector("output");
let pc, resource;
const headers = { Authorization: "Bearer " + grant };
function label(en, cn) {
  status.textContent = zh ? cn : en;
}
let previousState;
function signal(state) {
  if (state === previousState) return;
  previousState = state;
  window.webkit?.messageHandlers?.cameraState?.postMessage(state);
}
function stop() {
  signal("offline");
  pc?.close();
  pc = null;
  if (resource) {
    fetch(resource, { method: "DELETE", headers, keepalive: true }).catch(
      () => {},
    );
    resource = null;
  }
}
async function start() {
  label("Connecting camera…", "正在连接画面…");
  try {
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.ontrack = (e) => {
      video.srcObject = new MediaStream([e.track]);
      video.play().catch(() => {});
    };
    video.onplaying = () => {
      status.textContent = "";
      signal("live");
    };
    pc.onconnectionstatechange = () => {
      if (
        !pc ||
        ["failed", "disconnected", "closed"].includes(pc.connectionState)
      ) {
        label("Camera disconnected", "画面已断开");
        signal("offline");
      }
    };
    await pc.setLocalDescription(await pc.createOffer());
    const r = await fetch("/play/rtc", {
      method: "POST",
      headers: { ...headers, "content-type": "application/sdp" },
      body: pc.localDescription.sdp,
    });
    if (r.status !== 201) throw Error("Camera unavailable");
    resource = r.headers.get("Location");
    await pc.setRemoteDescription({ type: "answer", sdp: await r.text() });
  } catch {
    stop();
    label("Camera unavailable", "画面暂不可用");
  }
}
addEventListener("pagehide", stop);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stop();
});
void start();
// Freeze input if frames stop, even before ICE declares a disconnection.
let lastFrame = 0;
if (video.requestVideoFrameCallback) {
  const frame = () => {
    lastFrame = performance.now();
    if (!document.hidden && pc?.connectionState === "connected") {
      signal("live");
      status.textContent = "";
    }
    video.requestVideoFrameCallback(frame);
  };
  video.requestVideoFrameCallback(frame);
  setInterval(() => {
    if (lastFrame && performance.now() - lastFrame > 1500) {
      signal("offline");
      label("Waiting for live frames", "等待实时画面恢复");
    }
  }, 500);
}
