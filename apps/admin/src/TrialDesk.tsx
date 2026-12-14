import React, { useEffect, useState } from "react";
import {
  calmingPresets,
  presetNames,
  selectedTrack,
  type TrialSound,
} from "../../../packages/contracts/trial-sound";
import { useRead, type Desk } from "./SupportCommon";
import { CatalogPager, useCatalogPage } from "./CatalogPager";
import { KeeperArchive } from "./KeeperArchive";
import "./kits.css";
import "./equipment.css";
import type {
  TrialContent,
  TrialPet,
  TrialVideo,
} from "../../../packages/contracts/mobile-trial";

async function upload(
  desk: Desk,
  file: File | undefined,
  format: "jpg" | "mp4" | "m4a",
  apply: (name: string) => void,
) {
  if (!file) return;
  await desk.run(async () => {
    if (file.size > 7 * 1024 * 1024) throw Error("素材上限为 7 MiB");
    const data = await new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onerror = () => reject(Error("无法读取文件"));
      r.onload = () => resolve(String(r.result).split(",")[1]);
      r.readAsDataURL(file);
    });
    const result = await desk.api("trialMedia", { format, data });
    apply(result.name);
  });
}

function SoundEditor({
  desk,
  album,
  clip,
  value,
  change,
}: {
  desk: Desk;
  album: boolean;
  clip: string;
  value?: TrialSound;
  change: (v: TrialSound) => void;
}) {
  const mode = value?.mode ?? "original";
  const name =
    selectedTrack(value) ?? (!album && mode === "original" ? clip : "");
  const [preview, setPreview] = useState<{ name: string; url: string }>();
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview.url);
    },
    [preview],
  );
  return (
    <fieldset>
      <legend>作品声音</legend>
      <label>
        声音来源
        <select
          value={mode}
          onChange={(e) => {
            setPreview(undefined);
            switch (e.target.value) {
              case "preset":
                change({ mode: "preset", preset: "willow" });
                break;
              case "custom":
                change({ mode: "custom", track: "" });
                break;
              default:
                change({ mode: "original" });
            }
          }}
        >
          <option value="original">
            {album ? "原声（同期录音）" : "视频原声"}
          </option>
          <option value="preset">内置音频</option>
          <option value="custom">上传自定义音轨</option>
        </select>
      </label>
      {value?.mode === "preset" && (
        <label>
          内置曲目
          <select
            value={value.preset}
            onChange={(e) =>
              change({
                mode: "preset",
                preset: e.target.value as keyof typeof presetNames,
              })
            }
          >
            {Object.entries(presetNames)
              .filter(([key]) => key in calmingPresets || key === value.preset)
              .map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
          </select>
        </label>
      )}
      {(mode === "custom" || (album && mode === "original")) && (
        <label>
          {mode === "custom" ? "自定义音轨" : "上传同期录音"}（M4A、MP3 或
          WAV，最多 7 MiB、3 分钟）
          <input
            disabled={desk.busy}
            required={!name}
            type="file"
            accept=".m4a,.mp3,.wav"
            onChange={(e) =>
              void upload(desk, e.target.files?.[0], "m4a", (track) =>
                change({ mode, track }),
              )
            }
          />
        </label>
      )}
      {name &&
        (value?.mode === "preset" ? (
          <audio
            key={name}
            aria-label="试听内置音频"
            controls
            preload="none"
            src={"/app/v1/assets/" + name}
          />
        ) : preview?.name === name ? (
          <audio
            controls
            autoPlay
            aria-label="试听作品声音"
            src={preview.url}
          />
        ) : (
          <button
            type="button"
            disabled={desk.busy}
            onClick={() =>
              void desk.run(async () => {
                const result = await desk.api(
                  "trialSoundPreview",
                  undefined,
                  name,
                );
                const bytes = Uint8Array.from(atob(result.data), (c) =>
                  c.charCodeAt(0),
                );
                setPreview({
                  name,
                  url: URL.createObjectURL(
                    new Blob([bytes], { type: result.type }),
                  ),
                });
              })
            }
          >
            试听
          </button>
        ))}
    </fieldset>
  );
}

function Editor({ pet, desk }: { pet: TrialPet; desk: Desk }) {
  const [content, set] = useState(pet.content),
    [published, publish] = useState(pet.published);
  const [adoptable, open] = useState(pet.adoptable),
    [adopter, assign] = useState(pet.adopter ?? ""),
    [query, search] = useState("");
  const members = useRead(desk, "trialMembers", { q: query }).data?.items ?? [];
  function field<K extends keyof TrialContent>(k: K, v: TrialContent[K]) {
    set((old) => ({ ...old, [k]: v }));
  }
  return (
    <form
      className="trial-editor"
      onSubmit={(e) => {
        e.preventDefault();
        void desk.run(async () => {
          await desk.api(
            "trialEdit",
            {
              revision: pet.revision,
              published,
              content,
              adoptable,
              adopter: adopter || null,
            },
            pet.id,
          );
          await desk.refresh();
        });
      }}
    >
      <h2>
        {pet.species} · {pet.content.name}
      </h2>
      {content.members && (
        <fieldset>
          <legend>饲养单元成员 · {content.members.length} 只</legend>
          {content.members.map((name, index) => (
            <label key={index}>
              成员 {index + 1}
              <input required maxLength={30} value={name} onChange={(e) =>
                field("members", content.members!.map((old, i) => i === index ? e.target.value : old))} />
            </label>
          ))}
          <p>单元共用一个爱宠账号、直播间和认养入口。成员名称不可重复。</p>
        </fieldset>
      )}
      <fieldset>
        <legend>认养设置</legend>
        <label>
          <input
            type="checkbox"
            checked={adoptable}
            onChange={(e) => open(e.target.checked)}
          />
          开放认养
        </label>
        <p>开启后，多位会员可免费认养。关闭仅暂停新增。下方指定的认养人会公开展示并可记录照护，设备操作需在饲养单元另行授权。</p>
        <label>
          查找注册用户（昵称或公开 ID）
          <input value={query} onChange={(e) => search(e.target.value)} />
        </label>
        <label>
          认养人
          <select value={adopter} onChange={(e) => assign(e.target.value)}>
            <option value="">尚未分配</option>
            {adopter &&
              !members.some((m: { id: string }) => m.id === adopter) && (
                <option value={adopter}>{adopter}</option>
              )}
            {members.map((m: { id: string; nickname: string }) => (
              <option key={m.id} value={m.id}>
                {m.nickname} · {m.id}
              </option>
            ))}
          </select>
        </label>
      </fieldset>
      <label>
        名称
        <input
          required
          maxLength={30}
          value={content.name}
          onChange={(e) => field("name", e.target.value)}
        />
      </label>
      <label>
        标题
        <input
          required
          maxLength={80}
          value={content.title}
          onChange={(e) => field("title", e.target.value)}
        />
      </label>
      <label>
        首页介绍
        <textarea
          required
          maxLength={240}
          value={content.intro}
          onChange={(e) => field("intro", e.target.value)}
        />
      </label>
      <label>
        内容形式
        <select
          value={content.format}
          onChange={(e) => {
            const format = e.target.value as TrialContent["format"];
            set((old) => ({
              ...old,
              format,
              sound:
                format === "album" && !selectedTrack(old.sound)
                  ? { mode: "preset", preset: "willow" }
                  : old.sound,
            }));
          }}
        >
          <option value="video">短视频</option>
          <option value="album">图文</option>
          <option value="live">直播预告</option>
        </select>
      </label>
      {content.format === "video" && (
        <label>
          视频源文件名（MP4）
          <input
            value={content.clip}
            onChange={(e) => field("clip", e.target.value)}
          />
        </label>
      )}
      {content.format === "video" && (
        <label>
          上传短视频（MP4，最多 7 MiB，建议原片短边至少 720 像素）
          <input
            disabled={desk.busy}
            type="file"
            accept="video/mp4"
            onChange={(e) =>
              void upload(desk, e.target.files?.[0], "mp4", (v) =>
                field("clip", v),
              )
            }
          />
        </label>
      )}
      {content.format !== "live" && (
        <SoundEditor
          desk={desk}
          album={content.format === "album"}
          clip={content.clip}
          value={content.sound}
          change={(v) => field("sound", v)}
        />
      )}
      {content.format === "album" && (
        <AlbumPages desk={desk} pages={content.pages} change={(v) => field("pages", v)} />
      )}
      {content.format === "live" && (
        <label>
          直播预告
          <input
            required
            maxLength={160}
            value={content.liveNote}
            onChange={(e) => field("liveNote", e.target.value)}
          />
        </label>
      )}
      {!content.members && <label>
        演示设备绑定
        <select
          value={content.binding}
          onChange={(e) =>
            field("binding", e.target.value as TrialContent["binding"])
          }
        >
          <option value="none">未绑定</option>
          <option value="feeder">虚拟喂食器</option>
          {pet.species !== "孔雀鱼" && <option value="lamp">虚拟互动灯</option>}
        </select>
      </label>}
      <label>
        <input
          type="checkbox"
          checked={published}
          onChange={(e) => publish(e.target.checked)}
        />{" "}
        发布至移动端
      </label>
      <button disabled={desk.busy}>保存发布状态与内容</button>
    </form>
  );
}
function PetLookup({
  desk,
  choose,
}: {
  desk: Desk;
  choose: (p: TrialPet) => void;
}) {
  const page = useCatalogPage(desk, "trialDesk", "pets");
  return (
    <div>
      <CatalogPager page={page} label="关联目标" />
      {page.read.failure && <p role="alert">{page.read.failure}</p>}
      {(page.read.data?.items ?? []).map((p: TrialPet) => (
        <button type="button" key={p.id} onClick={() => choose(p)}>
          {p.content.name} · {p.species}
        </button>
      ))}
    </div>
  );
}
function AlbumPages({desk, pages, change}: {
  desk: Desk; pages: TrialContent["pages"]; change: (pages: TrialContent["pages"]) => void;
}) {
  return (
        <fieldset>
          <legend>图文分页</legend>
          {pages.map((p, i) => (
            <div key={i}>
              <label>
                第 {i + 1} 页插画
                <select
                  value={p.image}
                  onChange={(e) =>
                    change(
                      pages.map((v, j) =>
                        i === j
                          ? { ...v, image: e.target.value as typeof p.image }
                          : v,
                      ),
                    )
                  }
                >
                  {p.image.startsWith("asset-") && (
                    <option value={p.image}>已上传图片</option>
                  )}
                  <option value="dawn">晨光</option>
                  <option value="dusk">暮色</option>
                </select>
              </label>
              <label>
                上传第 {i + 1} 页图片（JPEG，最多 7 MiB）
                <input
                  disabled={desk.busy}
                  type="file"
                  accept="image/jpeg"
                  onChange={(e) =>
                    void upload(desk, e.target.files?.[0], "jpg", (name) =>
                      change(
                        pages.map((v, j) =>
                          j === i ? { ...v, image: name } : v,
                        ),
                      ),
                    )
                  }
                />
              </label>
              <label>
                图说
                <input
                  required
                  maxLength={100}
                  value={p.text}
                  onChange={(e) =>
                    change(
                      pages.map((v, j) =>
                        i === j ? { ...v, text: e.target.value } : v,
                      ),
                    )
                  }
                />
              </label>
              <button
                type="button"
                disabled={pages.length === 1}
                onClick={() =>
                  change(
                    pages.filter((_, j) => j !== i),
                  )
                }
              >
                移除此页
              </button>
            </div>
          ))}
          <button
            type="button"
            disabled={pages.length >= 9}
            onClick={() =>
              change( [
                ...pages,
                { image: "dawn", text: "晨光" },
              ])
            }
          >
            添加一页
          </button>
        </fieldset>
  );
}
function VideoForm({
  initial,
  pets,
  desk,
  created,
}: {
  initial: TrialVideo;
  pets: TrialPet[];
  desk: Desk;
  created?: () => void;
}) {
  const [video, set] = useState(initial);
  const [open, expand] = useState(false);
  const [lookup, searching] = useState(false);
  const [chosen, choose] = useState<TrialPet>();
  const choices =
    chosen && !pets.some((p) => p.id === chosen.id) ? [...pets, chosen] : pets;
  const field = <K extends keyof TrialVideo>(key: K, value: TrialVideo[K]) =>
    set((old) => ({ ...old, [key]: value }));
  const format = video.format ?? "video";
  const kind = format === "video" ? "视频" : format === "album" ? "图文" : "直播";
  return (
    <details
      className="trial-editor"
      onToggle={(e) => expand(e.currentTarget.open)}
    >
      <summary>
        {initial.revision
          ? initial.title + (initial.published ? " · 已发布" : " · 草稿")
          : "添加作品"}
      </summary>
      {open && lookup && (
        <PetLookup
          desk={desk}
          choose={(p) => {
            choose(p);
            field("petId", p.id);
            searching(false);
          }}
        />
      )}
      {open && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void desk.run(async () => {
              const { id, playClip: _publishedFile, pages, liveNote, ...fields } = video;
              const body = { ...fields, format, ...(format === "album" && { pages }), ...(format === "live" && { liveNote }) };
              await desk.api("trialVideoSave", body, id);
              if (!initial.revision) created?.();
              await desk.refresh();
            });
          }}
        >
          <label>
            关联爱宠
            <select
              aria-label="关联爱宠"
              value={video.petId}
              onChange={(e) => field("petId", e.target.value)}
            >
              {choices.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.content.name} · {p.species}
                </option>
              ))}
            </select>
          </label>
          <button type="button" onClick={() => searching(!lookup)}>
            {lookup ? "收起查找" : "查找其他爱宠"}
          </button>
          <label>作品类型
            <select value={format} onChange={e => {
              const next = e.target.value as TrialContent["format"];
              set(old => ({ ...old, format: next, clip: "", sound: next === "album" ? {mode: "preset", preset: "willow"} : {mode:"original"},
                pages: next === "album" ? [{image: "dawn", text: old.title || "观察记录"}] : undefined, liveNote: next === "live" ? (old.liveNote || "") : undefined }));
            }}>
              <option value="video">短视频</option><option value="album">图文</option><option value="live">直播</option>
            </select>
          </label>
          <label>
            {kind}标题
            <input
              required
              maxLength={80}
              value={video.title}
              onChange={(e) => field("title", e.target.value)}
            />
          </label>
          <label>
            {kind}介绍及素材署名
            <textarea
              required
              maxLength={600}
              value={video.intro}
              onChange={(e) => field("intro", e.target.value)}
            />
          </label>
          {format === "video" && <label>
            视频文件（MP4，最多 7 MiB，建议原片短边至少 720 像素）
            <input
              disabled={desk.busy}
              type="file"
              accept="video/mp4"
              onChange={(e) =>
                void upload(desk, e.target.files?.[0], "mp4", (v) =>
                  field("clip", v),
                )
              }
            />
          </label>}
          {format === "album" && <AlbumPages desk={desk} pages={video.pages ?? []} change={v => field("pages",v)} />}
          {format === "live" && <label>直播预告<input required maxLength={160} value={video.liveNote ?? ""} onChange={e => field("liveNote", e.target.value)} /></label>}
          {format === "live" && <p>直播画面使用该爱宠在饲养单元中关联的摄像头。</p>}
          {format !== "live" && <SoundEditor
            desk={desk}
            album={format === "album"}
            clip={video.clip}
            value={video.sound}
            change={(v) => field("sound", v)}
          />}
          {video.clip && <span>已选视频</span>}
          <label>
            封面（JPEG）
            <input
              disabled={desk.busy}
              type="file"
              accept="image/jpeg"
              onChange={(e) =>
                void upload(desk, e.target.files?.[0], "jpg", (v) =>
                  field("poster", v),
                )
              }
            />
          </label>
          {initial.revision > 0 && (
            <button
              type="button"
              disabled={desk.busy}
              onClick={() => {
                if (
                  window.confirm(
                    "从作品墙和片库删除《" + initial.title + "》？",
                  )
                ) {
                  void desk.run(async () => {
                    await desk.api(
                      "trialVideoRemove",
                      { revision: initial.revision },
                      initial.id,
                    );
                    await desk.refresh();
                  });
                }
              }}
            >
              删除作品
            </button>
          )}
          {(initial.format ?? "video") === "video" && initial.published &&
            pets.some((p) => p.id === initial.petId && p.published) && (
              <video
                controls
                preload="none"
                style={{ maxWidth: "100%", maxHeight: 320 }}
                src={"/app/v1/assets/" + (initial.playClip ?? initial.clip)}
              />
            )}
          <label>
            <input
              type="checkbox"
              checked={video.published}
              onChange={(e) => field("published", e.target.checked)}
            />
            在手机展示
          </label>
          <button disabled={desk.busy || (format === "video" && !video.clip)}>保存{kind}</button>
        </form>
      )}
    </details>
  );
}

function PetVideos({
  pet,
  pets,
  desk,
}: {
  pet: TrialPet;
  pets: TrialPet[];
  desk: Desk;
}) {
  const [newID, resetID] = useState(() => crypto.randomUUID());
  const page = useCatalogPage(desk, "trialDesk", "videos", { pet: pet.id });
  const videos: TrialVideo[] = page.read.data?.videos ?? [];
  return (
    <section>
      <h2>{pet.content.name}的作品库</h2>
      <CatalogPager page={page} label="作品" />
      {page.read.failure && <p role="alert">{page.read.failure}</p>}
      {page.filter && page.read.data && !videos.length && (
        <p>没有匹配的作品。</p>
      )}
      {pet.content.format === "video" && (
        <p>首页主视频「{pet.content.title}」可在上方编辑。</p>
      )}
      {videos.map((v) => (
        <VideoForm
          key={v.id + ":" + v.revision}
          initial={v}
          pets={pets}
          desk={desk}
        />
      ))}
      <VideoForm
        key={newID}
        created={() => resetID(crypto.randomUUID())}
        initial={{
          id: newID,
          petId: pet.id,
          title: "",
          intro: "",
          clip: "",
          poster: "dawn",
          published: false,
          revision: 0,
        }}
        pets={pets}
        desk={desk}
      />
    </section>
  );
}

function PetArchive({ pet, desk }: { pet: TrialPet; desk: Desk }) {
  const [open, show] = useState(false);
  return (
    <div className="support equipment kit-desk">
      <details
        className="kit-card keeper-plan"
        onToggle={(e) => show(e.currentTarget.open)}
      >
        <summary>
          <span>成长档案与历史轨迹</span> · {pet.content.name}
        </summary>
        {open && (
          <div className="stack tight">
            <small>以下时间均为北京时间</small>
            <KeeperArchive desk={desk} source="keeperPetGrowth" target={pet.id} />
          </div>
        )}
      </details>
    </div>
  );
}

export function TrialDesk(desk: Desk) {
  const petPage = useCatalogPage(desk, "trialDesk", "pets"),
    invitePage = useCatalogPage(desk, "trialDesk", "invites"),
    data = petPage.read,
    pets: TrialPet[] = data.data?.items ?? [];
  const [id, select] = useState(""),
    [code, issued] = useState(""),
    [hours, duration] = useState(24),
    [count, limit] = useState(1);
  const pet = pets.find((x) => x.id === id) ?? pets[0];
  return (
    <section className="trial-desk">
      <header>
        <h1>爱宠家内测</h1>
      </header>
      {data.failure && <p role="alert">{data.failure}</p>}
      <CatalogPager page={petPage} label="展示爱宠" />
      {petPage.filter && data.data && !pets.length && <p>没有匹配的爱宠。</p>}
      <div className="trial-columns">
        <aside>
          {pets.map((p) => (
            <button
              key={p.id}
              aria-pressed={pet?.id === p.id}
              onClick={() => select(p.id)}
            >
              {p.content.name} · {p.species} ·{" "}
              {p.published ? "已发布" : "已下架"}
            </button>
          ))}
        </aside>
        {pet && (
          <div className="trial-profile" key={pet.id + ":" + pet.revision}>
            {desk.role === "admin" && <PetArchive pet={pet} desk={desk} />}
            <Editor pet={pet} desk={desk} />
          </div>
        )}
      </div>
      {pet && <PetVideos key={pet.id} pet={pet} pets={pets} desk={desk} />}
      <form
        className="trial-editor"
        onSubmit={(e) => {
          e.preventDefault();
          void desk.run(async () => {
            const r = await desk.api("trialInvite", { hours, count });
            issued(r.codes.join("\n"));
            await desk.refresh();
          });
        }}
      >
        <h2>签发内测邀请码</h2>
        <label>
          有效小时
          <input
            type="number"
            min="1"
            max="720"
            required
            value={hours}
            onChange={(e) => duration(+e.target.value)}
          />
        </label>
        <label>
          生成单次码数量
          <input
            type="number"
            min="1"
            max="50"
            required
            value={count}
            onChange={(e) => limit(+e.target.value)}
          />
        </label>
        <button disabled={desk.busy}>签发邀请码</button>
        {code && (
          <output>
            本次邀请码 <pre>{code}</pre>
          </output>
        )}
      </form>
      <h2>邀请码使用记录</h2>
      <CatalogPager page={invitePage} label="邀请码末六位" />
      {invitePage.filter &&
        invitePage.read.data &&
        !invitePage.read.data.invites.length && <p>没有匹配的邀请码。</p>}
      {invitePage.read.failure && <p role="alert">{invitePage.read.failure}</p>}
      <table>
        <thead>
          <tr>
            <th>末六位</th>
            <th>状态</th>
            <th>到期时间</th>
            <th>使用时间</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {(invitePage.read.data?.invites ?? []).map(
            (v: {
              id: string;
              suffix: string | null;
              state: string;
              used: number | null;
              expires: number;
            }) => (
              <tr key={v.id}>
                <td>{v.suffix ?? "旧版码"}</td>
                <td>{v.state}</td>
                <td>{new Date(v.expires).toLocaleString()}</td>
                <td>{v.used ? new Date(v.used).toLocaleString() : "—"}</td>
                <td>
                  {v.state === "未用" && (
                    <button
                      disabled={desk.busy}
                      onClick={() =>
                        void desk.run(async () => {
                          await desk.api("trialDisable", {}, v.id);
                          await desk.refresh();
                        })
                      }
                    >
                      停用
                    </button>
                  )}
                </td>
              </tr>
            ),
          )}
        </tbody>
      </table>
    </section>
  );
}
