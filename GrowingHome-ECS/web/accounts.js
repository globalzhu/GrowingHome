(() => {
  "use strict";

  const base = "/hub/";
  const login = document.getElementById("gh-login");
  const description = "所有成员共享同一个模拟龟缸，可以查看模拟画面、喂食和控制设备。这里无法接入真实设备。";
  const usernameField = `<label>用户名
    <input name="username" required autocomplete="username" autocapitalize="none" spellcheck="false"
      pattern="[A-Za-z0-9][A-Za-z0-9_\\-]{2,31}" maxlength="32"
      title="3 至 32 个字符，以英文字母或数字开头，可包含下划线和短横线">
  </label>`;

  async function request(action, body) {
    const options = { cache: "no-store", credentials: "same-origin" };
    if (body) {
      options.method = "POST";
      options.headers = { "Content-Type": "application/json" };
      options.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(base + "account/" + action, options);
    } catch {
      throw new Error("连接失败，请检查网络后重试。");
    }
    if (response.status === 401 && !login && action !== "password") {
      location.replace(base + "login");
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || (body && !data.ok)) {
      throw new Error(data?.error || "操作失败，请稍后重试。");
    }
    return data;
  }

  function message(target, text, error = false) {
    target.classList.toggle("gh-error", error);
    target.textContent = text;
  }

  function onSubmit(form, handler) {
    const feedback = form.querySelector('[role="status"]');
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (form.hasAttribute("aria-busy")) return;
      const data = Object.fromEntries(new FormData(form));
      form.setAttribute("aria-busy", "true");
      for (const field of form.elements) field.disabled = true;
      message(feedback, "正在提交…");
      try {
        await handler(data, feedback);
      } catch (error) {
        message(feedback, error.message, true);
      } finally {
        form.removeAttribute("aria-busy");
        for (const field of form.elements) field.disabled = false;
      }
    });
  }

  if (login) {
    document.body.classList.add("gh-login-page");
    document.title = "登录 · GrowingHome";
    login.innerHTML = `<section class="card">
      <div class="brand"><img src="${base}static/icon.svg" width="36" height="36" alt="">GrowingHome</div>
      <h1>登录共享龟缸</h1>
      <p class="muted">${description}</p>
      <form class="gh-form" method="post">
        ${usernameField}
        <label>密码<input name="password" type="password" required autocomplete="current-password"></label>
        <button class="btn">登录</button>
        <div role="status"></div>
      </form>
    </section>`;
    onSubmit(login.querySelector("form"), async (data) => {
      await request("login", data);
      location.replace(base);
    });
    return;
  }

  const settings = document.getElementById("settings");
  const entry = document.createElement("button");
  entry.type = "button";
  entry.className = "btn ghost";
  entry.id = "gh-account-entry";
  entry.textContent = "我的账号";
  settings.querySelector("h3").after(entry);
  // 原设置框按 returnValue 决定是否保存。按 Esc 时要丢弃上次的保存结果。
  settings.addEventListener("cancel", () => { settings.returnValue = "cancel"; });
  entry.addEventListener("click", openAccount);

  async function openAccount() {
    const dialog = document.createElement("dialog");
    dialog.id = "gh-account";
    dialog.setAttribute("aria-labelledby", "gh-account-title");
    dialog.innerHTML = `
      <div class="card-head">
        <h2 id="gh-account-title">我的账号</h2>
        <button type="button" class="btn ghost" id="gh-close">关闭</button>
      </div>
      <div class="card-head">
        <strong id="gh-name">读取中…</strong>
        <button type="button" class="btn ghost" id="gh-logout">退出登录</button>
      </div>
      <div id="gh-message" role="status"></div>
      <p class="muted">${description}</p>
      <details hidden>
        <summary>修改密码</summary>
        <form class="gh-form" method="post">
          <input name="username" hidden autocomplete="username">
          <label>当前密码<input name="current" type="password" required autocomplete="current-password"></label>
          <label>新密码<input name="password" type="password" required autocomplete="new-password" placeholder="12 至 128 个字符"></label>
          <label>确认新密码<input name="confirmation" type="password" required autocomplete="new-password"></label>
          <button class="btn">保存新密码</button>
          <div role="status"></div>
        </form>
      </details>`;
    document.body.append(dialog);
    const feedback = dialog.querySelector("#gh-message");
    dialog.querySelector("#gh-close").onclick = () => dialog.close();
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    dialog.querySelector("#gh-logout").onclick = async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await request("logout", {});
        location.replace(base + "login");
      } catch (error) {
        message(feedback, error.message, true);
        button.disabled = false;
      }
    };
    dialog.showModal();
    try {
      const me = await request("me");
      if (!dialog.open) return;
      dialog.querySelector("#gh-name").textContent = me.username + (me.owner ? " · 所有者" : " · 共同管理员");
      dialog.querySelector("details").hidden = false;
      const form = dialog.querySelector("form");
      form.elements.username.defaultValue = me.username;
      onSubmit(form, async ({ current, password, confirmation }, status) => {
        checkPassword(password);
        if (password !== confirmation) throw new Error("两次输入的新密码不一致。");
        await request("password", { current, password });
        form.reset();
        message(status, "密码已修改。");
      });
      if (me.owner) manageMembers(dialog, me.username);
    } catch (error) {
      dialog.querySelector("#gh-name").textContent = "账号信息不可用";
      message(feedback, error.message, true);
    }
  }

  function checkPassword(password) {
    const length = Array.from(password).length;
    if (length < 12 || length > 128) throw new Error("密码长度应为 12 至 128 个字符。");
  }

  function manageMembers(dialog, owner) {
    const section = document.createElement("section");
    section.innerHTML = `
      <h3>龟缸成员</h3>
      <ul class="list"></ul>
      <div role="status" id="gh-list-status"></div>
      <details>
        <summary>添加共同管理员</summary>
        <form class="gh-form" method="post" autocomplete="off">
          ${usernameField}
          <span class="muted">3 至 32 个字符，以英文字母或数字开头，可包含下划线和短横线。</span>
          <label>初始密码<input type="password" name="password" required autocomplete="new-password" placeholder="12 至 128 个字符"></label>
          <div class="row">
            <button type="button" class="btn ghost" id="gh-generate">生成随机密码</button>
            <button class="btn">创建账号</button>
          </div>
          <div role="status"></div>
        </form>
        <div id="gh-invite" hidden>
          <p>账号已创建。请私下发送登录信息，提醒对方登录后修改密码。</p>
          <textarea readonly rows="4" aria-label="登录信息" hidden></textarea>
          <div class="row">
            <button type="button" class="btn" id="gh-copy">复制登录信息</button>
            <button type="button" class="btn ghost" id="gh-done">完成并清除</button>
          </div>
          <div role="status"></div>
        </div>
      </details>`;
    dialog.append(section);
    const list = section.querySelector("ul");
    const status = section.querySelector("#gh-list-status");
    const form = section.querySelector("form");
    const invite = section.querySelector("#gh-invite");
    const credentials = invite.querySelector("textarea");
    const copyStatus = invite.querySelector('[role="status"]');

    async function loadUsers() {
      message(status, "正在读取成员…");
      try {
        const { users } = await request("users");
        list.replaceChildren();
        for (const user of users) {
          const row = document.createElement("li");
          const name = document.createElement("span");
          name.textContent = user.username + (user.owner ? "（所有者）" : "");
          row.append(name);
          if (!user.owner && user.username !== owner) {
            const remove = document.createElement("button");
            remove.type = "button";
            remove.className = "btn ghost gh-remove";
            remove.textContent = "移除";
            remove.setAttribute("aria-label", "移除成员 " + user.username);
            remove.onclick = async () => {
              if (!confirm(`确认移除成员「${user.username}」？该账号将失去龟缸的查看和管理权限。`)) return;
              remove.disabled = true;
              try {
                await request("remove", { username: user.username });
                row.remove();
                message(status, "已移除成员 " + user.username);
              } catch (error) {
                message(status, error.message, true);
                remove.disabled = false;
              }
            };
            row.append(remove);
          }
          list.append(row);
        }
        message(status, "");
      } catch (error) {
        message(status, error.message, true);
      }
    }

    section.querySelector("#gh-generate").onclick = () => {
      const bytes = crypto.getRandomValues(new Uint8Array(18));
      form.elements.password.value = btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_");
      message(form.querySelector('[role="status"]'), "已生成随机密码。创建账号后可复制登录信息。");
    };
    onSubmit(form, async ({ username, password }, feedback) => {
      checkPassword(password);
      await request("users", { username, password });
      form.reset();
      message(feedback, "");
      form.hidden = true;
      credentials.value = `GrowingHome 共享龟缸\n${location.origin}${base}login\n用户名：${username}\n初始密码：${password}`;
      invite.hidden = false;
      section.querySelector("#gh-copy").focus();
      await loadUsers();
    });
    section.querySelector("#gh-copy").onclick = async () => {
      try {
        await navigator.clipboard.writeText(credentials.value);
        message(copyStatus, "已复制登录地址、用户名和初始密码。");
      } catch {
        credentials.hidden = false;
        credentials.select();
        message(copyStatus, "请手动复制选中的登录信息。");
      }
    };
    section.querySelector("#gh-done").onclick = () => {
      credentials.value = "";
      credentials.hidden = true;
      message(copyStatus, "");
      invite.hidden = true;
      form.hidden = false;
      form.elements.username.focus();
    };
    loadUsers();
  }
})();
