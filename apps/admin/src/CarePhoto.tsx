import React, { useEffect, useRef, useState } from "react";
import { operations } from "../../../packages/contracts/operations";
export function CarePhotoInput({
  onChange,
  disabled = false,
}: {
  onChange: (base64: string) => void;
  disabled?: boolean;
}) {
  const [preview, show] = useState(""),
    [notice, set] = useState(""),
    generation = useRef(0);
  async function load(file?: File) {
    const n = ++generation.current;
    onChange("");
    show("");
    set("");
    if (!file) return;
    if (
      file.size > 20 * 1024 * 1024 ||
      !/^image\/(jpeg|png|webp|heic|heif)$/.test(file.type)
    ) {
      set("请选择 20 MB 以内的照片。");
      return;
    }
    set("正在检查照片…");
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      if (n !== generation.current) return;
      const scale = Math.min(
        1,
        1600 / Math.max(img.naturalWidth, img.naturalHeight),
      );
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw Error();
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL("image/jpeg", 0.84),
        encoded = data.split(",")[1];
      if (!encoded || encoded.length > 2800000) throw Error();
      show(data);
      onChange(encoded);
      set("");
    } catch {
      if (n === generation.current)
        set("无法读取照片，请改用清晰的 JPEG 或 PNG 再试。");
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return (
    <div className="care-photo">
      <label>
        现场照片
        <input
          type="file"
          capture="environment"
          accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
          disabled={disabled}
          onChange={(e) => void load(e.target.files?.[0])}
        />
      </label>
      {notice && <p role="status">{notice}</p>}
      {preview && (
        <>
          <img src={preview} alt="待提交的现场照片" />
          <small>提交前请确认画面中没有人脸、地址或门禁信息。</small>
        </>
      )}
    </div>
  );
}
export function CarePhoto({ id }: { id: string }) {
  const [src, show] = useState(""),
    [busy, loading] = useState(false),
    [error, fail] = useState(false);
  useEffect(() => {
    show("");
    fail(false);
  }, [id]);
  async function open() {
    if (src) {
      show("");
      return;
    }
    loading(true);
    fail(false);
    try {
      const response = await fetch(
        operations.carePhoto.path.replace("{id}", encodeURIComponent(id)),
        { cache: "no-store" },
      );
      if (!response.ok) throw Error();
      const { image } = await response.json();
      show("data:image/jpeg;base64," + image);
    } catch {
      fail(true);
    } finally {
      loading(false);
    }
  }
  return (
    <div className="care-photo">
      <button type="button" disabled={busy} onClick={() => void open()}>
        {src ? "收起照片" : busy ? "正在读取…" : "查看现场照片"}
      </button>
      {error && <p role="alert">照片读取失败，请检查登录状态。</p>}
      {src && <img src={src} alt="已归档的现场照片" />}
    </div>
  );
}
