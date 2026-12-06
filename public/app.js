const $ = (id) => document.getElementById(id);
const icon = (name) => `<svg class="ico" aria-hidden="true"><use href="#${name}"/></svg>`;
const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const button = (action, label, glyph = "", style = "text-button") => `<button type="button" class="${style}" data-action="${action}">${glyph ? icon(glyph) : ""}${escape(label)}</button>`;
const photo = (url, alt) => `<img src="${escape(url)}" alt="${escape(alt)}">`;
const demoResult = "/assets/demo-result.png";
const demoPerson = "/assets/demo-person.jpg";
const pendingKey = "fitting-operation";
const helpfulOptions = ["有帮助", "没帮助", "还说不准"];
const issueOptions = ["颜色偏差", "领口或袖型不符", "图案失真", "人物变化", "其他"];
const state = {
  garments: [], demo: false, live: null, consentVersion: "", tab: "catalog", garment: null, person: null,
  job: null, showJob: false, original: false, loadedResult: null, poll: 0, expiry: 0,
  generation: 0, draftRevision: 0, validating: { person: 0, garment: 0 }, busyFiles: new Set(),
  submitting: false, pending: null, warning: "", retryUnlocked: false, feedbackDraft: null, savingFeedback: false
};
let previewKey = "", statusKey = "", modalOpener = null, demoDialog = false, demoCounted = false;
const viewedInFlight = new Set();

async function api(path, options = {}) {
  const result = await fetch(path, { credentials: "same-origin", cache: "no-store", ...options });
  const data = result.status === 204 ? {} : await result.json().catch(() => ({}));
  if (!result.ok) throw Object.assign(new Error(data.error || "请求未完成，请稍后再试。"), { status: result.status, code: data.code });
  return data;
}
function pendingId(value) {
  try {
    if (value === undefined) return sessionStorage.getItem(pendingKey);
    if (value) sessionStorage.setItem(pendingKey, value);
    else sessionStorage.removeItem(pendingKey);
  } catch { /* Browser storage can be disabled. */ }
}
function notify(message) { $("notice").textContent = message; }
function errorFor(field, message = "") {
  const el = $(field + "-error");
  el.textContent = message;
  el.hidden = !message;
}
function garmentName(g) { return [g.name, g.color].filter(Boolean).join(" · "); }
function release(input) { if (input?.file) URL.revokeObjectURL(input.url); }
function onDraftChange() {
  state.draftRevision++;
  state.showJob = false;
  state.warning = "";
  state.original = false;
  previewKey = "";
}
function renderCatalog() {
  $("catalog-tab").setAttribute("aria-pressed", state.tab === "catalog");
  $("upload-tab").setAttribute("aria-pressed", state.tab === "upload");
  $("catalog").hidden = state.tab !== "catalog";
  $("garment-upload").hidden = state.tab !== "upload";
  $("catalog").innerHTML = state.garments.length ? state.garments.map((g) => {
    const chosen = g.id === state.garment?.id;
    return `<button class="garment-card" data-garment="${escape(g.id)}" aria-pressed="${chosen}" aria-label="${escape(garmentName(g))}">${photo(g.image, "")}${chosen ? '<span class="selected-tick">' + icon("check") + "</span>" : ""}<span class="card-copy"><strong>${escape(g.color || g.name)}</strong><small>${escape(g.name)}</small></span></button>`;
  }).join("") : '<p class="small">暂无精选商品，可上传自己的 T 恤图片。</p>';
}
function renderInputs() {
  const g = state.garment, p = state.person;
  $("selected-garment").hidden = !g;
  $("selected-garment").innerHTML = g ? photo(g.url, "") + `<span class="selected-label">已选 · ${escape(g.name)}</span>` + button("garment-zoom","查看原图") + button("change-garment","更换") : "";
  $("person-choose").hidden = !!p;
  $("selected-person").hidden = !p;
  $("selected-person").innerHTML = p ? photo(p.url, "") + '<span class="selected-label">我的照片</span>' + button("change-person","更换照片") + button("remove-person","移除") : "";
  $("local-note").hidden = !(p?.file || g?.file);
  renderCatalog();
  renderAvailability();
  renderPreview();
}
function active(job = state.job) { return job && ["submitting","processing","uncertain"].includes(job.status); }
function renderAvailability() {
  const missing = [];
  if (!state.garment) missing.push("选择商品");
  if (!state.person) missing.push("上传本人照片");
  if (!$("consent").checked) missing.push("确认图片使用权");
  const blocked = active() && !state.retryUnlocked;
  const offline = state.live === false;
  $("generate").disabled = !!(offline || missing.length || state.busyFiles.size || state.submitting || state.pending || blocked || !state.consentVersion);
  $("generate").querySelector("span").textContent = state.submitting ? "正在提交" : blocked ? "正在等待本次任务" : offline ? "生成服务未接通" : "生成试穿图";
  const hint = state.busyFiles.size ? "正在检查图片…" : missing.length ? "请" + missing.join("、") : "";
  $("submit-hint").textContent = offline ? "当前仅支持本机预览。管理员接通生成服务后即可试穿。" : hint;
  $("service-notice").hidden = !offline;
  renderStatus();
}
function photoStage(src, alt, options = {}) {
  const stage = $("stage");
  stage.classList.toggle("demo", !!options.demo);
  stage.innerHTML = "";
  const img = document.createElement("img");
  img.alt = alt;
  img.onload = () => {
    if (img.parentNode !== stage) return;
    options.loaded?.();
    if (!stage.querySelector("button")) stage.insertAdjacentHTML("beforeend", `<button class="icon-button zoom-float" data-action="${options.zoom}" aria-label="放大${escape(alt)}">${icon("expand")}</button>`);
  };
  img.onerror = () => {
    if (img.parentNode !== stage) return;
    stage.innerHTML = '<div class="stage-empty"><p>图片暂时无法显示</p>' + button("reload-preview","重新加载图片") + "</div>";
  };
  stage.append(img);
  img.src = src;
}
function renderPreview(force = false) {
  const job = state.showJob ? state.job : null;
  const result = job?.status === "succeeded" && job.resultUrl;
  const key = [job?.id,job?.status,state.original,state.demo,job?.resultUrl].join("/");
  if (!force && previewKey === key) return;
  previewKey = key;
  const badge = $("preview-badge"), bottom = $("preview-bottom"), stage = $("stage");
  badge.hidden = !job && !state.demo;
  $("feedback").hidden = true;
  stage.classList.remove("demo");
  if (result) {
    badge.textContent = "本次试穿";
    photoStage(state.original ? job.personUrl : job.resultUrl, state.original ? "我的原照" : "本次 AI 试穿效果", {
      zoom:"result-zoom", loaded: state.original ? undefined : () => recordView(job)
    });
    bottom.innerHTML = `<div class="preview-caption"><div><p class="caption-title">${escape(job.garmentName)}</p><p class="small">AI 试穿预览，颜色和细节可能有偏差。</p></div></div><div class="preview-actions"><button class="choice" data-action="compare-result" aria-pressed="${!state.original}">试穿效果</button><button class="choice" data-action="compare-person" aria-pressed="${state.original}">我的原照</button>${button("job-garment","查看商品图")}${button("next-garment","换件试试","arrow","soft-button")}</div>`;
    renderFeedback();
  } else if (job) {
    badge.textContent = "本次试穿";
    stage.innerHTML = `<div class="stage-empty">${icon("hanger")}<p>${escape(statusWords(job)[0])}</p></div>`;
    bottom.innerHTML = '<div class="preview-caption"><p class="caption-title">' + escape(job.garmentName) + "</p>" + button("job-garment","查看商品图") + "</div>";
  } else if (state.demo) {
    badge.textContent = "示例效果";
    photoStage(demoResult, "示例模特穿着白色、灰蓝色和黑色 T 恤的预制对照", { demo:true, zoom:"demo" });
    bottom.innerHTML = '<div class="preview-caption"><div><p class="caption-title">基础圆领 T 恤</p><p class="swatch-desc"><span class="swatches" aria-hidden="true"><i></i><i></i><i></i></span>示例模特 · 三色上身对照</p></div>' + button("demo","查看示例效果","external","soft-button") + "</div>";
  } else {
    stage.innerHTML = '<div class="stage-empty">' + icon("hanger") + "<p>你的试穿效果将在这里展示</p></div>";
    bottom.innerHTML = '<p class="small">生成后可同时对照本人原照和商品图。</p>';
  }
}
function statusWords(job) {
  if (job.status === "failed") return ["本次试穿未完成", job.error || "请检查所选图片后重新提交。"];
  if (job.status === "uncertain") return ["暂时无法确认生成状态", job.canCheckStatus ? "正在查询原任务，可稍后回来查看。重新生成可能产生新任务。" : "尚未取得服务方的接单凭据，系统不会自动重发。重新生成可能产生新任务。"];
  if (job.status === "succeeded") return ["试穿图已生成", ""];
  const wait = (Date.now() - job.createdAt) / 1000;
  return [job.status === "submitting" ? "正在提交试穿任务" : "正在生成试穿图", wait >= 120 ? "仍在处理，可稍后回来查看。" : wait >= 30 ? "生成时间比平时长，可稍后回来查看。" : "可离开此区域，或稍后回来查看。"];
}
function renderStatus() {
  const el = $("status"), job = state.job;
  let content = "";
  if (state.pending) {
    content = state.submitting ? "<strong>正在提交试穿任务</strong>" : "<strong>暂时无法确认提交状态</strong><small>请核对原操作，系统将优先恢复同一任务。</small>" + button("recover","核对原操作");
    const input = state.pending.input;
    if (input) content += '<div class="status-inputs">' + photo(input.person, "提交时的本人照") + photo(input.garment,"提交时的商品图") + "</div>";
  } else if (job) {
    const [title, desc] = statusWords(job);
    content = "<strong>" + escape(title) + "</strong><small>" + escape(desc) + "</small>";
    if (active(job)) content += '<div class="status-inputs">' + photo(job.personUrl,"本次任务的本人照") + photo(job.garmentUrl,"本次任务的商品图") + "</div>";
    if (job.status === "succeeded") content += button("show-task","查看试穿效果","arrow");
    else if (!state.showJob) content += button("show-task","查看本次任务");
    if (active(job) && Date.now() >= job.retryAt && job.retryAt && !state.retryUnlocked) content += button("unlock-retry","重新发起试穿");
  }
  if (state.warning) content += "<p>" + escape(state.warning) + "</p>";
  if (!state.consentVersion && state.warning) content += button("init-retry","重新连接");
  if (content === statusKey) return;
  statusKey = content;
  el.hidden = !content;
  el.innerHTML = content;
}
async function recordView(job) {
  if (state.job?.id !== job.id || !state.showJob) return;
  state.loadedResult = job.id;
  if (job.viewed || viewedInFlight.has(job.id)) { renderFeedback(); return; }
  viewedInFlight.add(job.id);
  try {
    await api(`/api/tryons/${encodeURIComponent(job.id)}/viewed`, { method:"POST" });
    if (state.job?.id === job.id) state.job.viewed = true;
  } catch {
    if (state.job?.id === job.id) state.warning = "结果已显示，浏览记录未同步。可重新同步后填写反馈。";
  } finally {
    viewedInFlight.delete(job.id);
    if (state.job?.id === job.id) { renderFeedback(); renderStatus(); }
  }
}
function renderFeedback() {
  const el = $("feedback"), job = state.job;
  el.hidden = !state.showJob || !job || state.loadedResult !== job.id;
  if (el.hidden) return;
  if (!job.viewed) {
    el.innerHTML = viewedInFlight.has(job.id) ? "" : button("sync-view","同步浏览记录");
    return;
  }
  const draft = state.feedbackDraft || job.feedback || {};
  const group = (field, items) => items.map((v) => `<button type="button" class="choice" data-field="${field}" data-value="${escape(v)}" aria-pressed="${draft[field] === v}" ${state.savingFeedback ? "disabled" : ""}>${escape(v)}</button>`).join("");
  el.innerHTML = "<h3>这张图有没有帮你判断自己是否喜欢这件衣服？</h3><p>你的判断（选填）</p>" + '<div class="option-row">' + group("helpful", helpfulOptions) + "</div><p>遇到的问题（选填）</p>" + '<div class="option-row">' + group("issue", issueOptions) + "</div>" + (state.feedbackDraft ? `<button class="text-button" data-action="save-feedback" ${state.savingFeedback ? "disabled" : ""}>${state.savingFeedback ? "正在保存…" : "保存反馈"}</button>` : job.feedback ? '<p>反馈已保存，可继续修改。</p>' : "");
}
function restoreInputs(job) {
  release(state.person); release(state.garment);
  state.person = { url:job.personUrl, id:job.personImageId };
  const entry = state.garments.find((g) => g.id === job.garmentId);
  state.garment = {
    id:job.garmentId, name:job.garmentName, url:job.garmentUrl, source:entry?.source || (job.garmentId ? "精选商品" : "本人上传"), sourceUrl:entry?.sourceUrl
  };
  state.tab = job.garmentId ? "catalog" : "upload";
}
function watchJob(job, show, restore) {
  clearTimeout(state.poll);
  if (state.job?.id !== job.id) {
    state.retryUnlocked = false;
    state.feedbackDraft = null;
    state.savingFeedback = false;
    state.loadedResult = null;
    state.original = false;
  }
  state.job = job;
  state.showJob = show;
  if (restore) restoreInputs(job);
  renderInputs();
  if (active(job)) pollJob(job.id);
}
function pollJob(id, backoff = 1400) {
  const generation = state.generation;
  const valid = () => generation === state.generation && state.job?.id === id;
  clearTimeout(state.poll);
  state.poll = setTimeout(async () => {
    if (!valid()) return;
    try {
      const { job } = await api("/api/tryons/" + encodeURIComponent(id));
      if (!valid()) return;
      state.job = job;
      state.warning = "";
      renderAvailability(); renderPreview();
      if (active(job)) pollJob(id, Math.min(8000, backoff * 1.45));
      else notify(statusWords(job)[0]);
    } catch (error) {
      if (!valid()) return;
      if (error.status === 404 || error.status === 401) { await resetLocal("本次资料已清除或过期，请重新选择图片。"); return; }
      state.warning = "暂时无法连接，联网后将继续查询同一任务。";
      renderStatus();
      pollJob(id, Math.min(15000, backoff * 2));
    }
  }, backoff);
}
function clearPending() {
  if (state.pending?.ownedUrls) for (const url of state.pending.ownedUrls) URL.revokeObjectURL(url);
  state.pending = null;
  pendingId(null);
}
async function init(message = "") {
  const generation = state.generation;
  try {
    const [catalog, session] = await Promise.all([api("/api/garments"), api("/api/session")]);
    if (generation !== state.generation) return;
    state.garments = catalog.garments;
    state.demo = catalog.demoAvailable;
    state.live = session.live;
    state.provider = session.provider;
    $("privacy-summary").textContent = "提交后由" + (state.provider === "volcengine" ? "火山引擎图片换装 V2" : " FASHN AI") + "处理照片。本应用保留资料 24 小时，可随时清除。";
    state.consentVersion = session.consentVersion;
    state.warning = message;
    clearTimeout(state.expiry);
    if (session.expiresAt) state.expiry = setTimeout(() => resetLocal("本次资料已到期，请重新选图。"), Math.max(0, session.expiresAt - Date.now() + 500));
    const id = pendingId();
    if (id && session.job?.operationId !== id) {
      state.pending ||= { id };
      state.warning = "刷新前的提交仍需核对。";
    } else {
      clearPending();
    }
    if (session.job) watchJob(session.job, !state.pending, !state.pending && !state.draftRevision);
    else {
      if (!state.garments.length) state.tab = "upload";
      renderInputs();
    }
  } catch {
    if (generation !== state.generation) return;
    state.warning = "暂时无法读取试衣间，请检查网络后重新连接。";
    renderAvailability();
  }
}
async function resetLocal(message) {
  state.generation++;
  clearTimeout(state.poll); clearTimeout(state.expiry);
  clearPending(); release(state.person); release(state.garment);
  state.person = null; state.garment = null; state.job = null; state.showJob = false;
  state.original = false; state.draftRevision = 0; state.submitting = false; state.consentVersion = "";
  state.warning = message; state.feedbackDraft = null; state.savingFeedback = false; state.tab = "catalog";
  state.validating.person++; state.validating.garment++; state.busyFiles.clear();
  $("consent").checked = false; $("person-file").value = ""; $("garment-file").value = "";
  errorFor("person"); errorFor("garment");
  if ($("modal").open) $("modal").close();
  renderInputs();
  await init(message);
}
async function validateFile(file) {
  if (/\.hei[cf]$/i.test(file.name) || /hei[cf]/i.test(file.type)) throw Error("请导出为 JPG 或 PNG 后上传。");
  if (file.size > 10 * 1024 * 1024) throw Error("图片超过 10 MiB，请缩小后上传。");
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const matches = (...values) => values.every((value, i) => value === bytes[i]);
  const text = (start,end) => String.fromCharCode(...bytes.slice(start,end));
  const type = matches(255,216,255) ? "image/jpeg" : matches(137,80,78,71,13,10,26,10) ? "image/png" : text(0,4) === "RIFF" && text(8,12) === "WEBP" ? "image/webp" : "";
  const extension = /\.([^.]+)$/.exec(file.name)?.[1].toLowerCase().replace(/^(?:jpg|jpe|jfif)$/, "jpeg");
  if (!type || (extension && "image/" + extension !== type) || (file.type && file.type !== "application/octet-stream" && file.type !== type)) {
    throw Error("图片格式不符，请选择有效的 JPG、PNG 或 WebP。");
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = url;
    await img.decode().catch(() => { throw Error("图片无法解码，请更换清晰完整的图片。"); });
    if (!img.naturalWidth || !img.naturalHeight || img.naturalWidth * img.naturalHeight > 24000000) throw Error("请将图片缩小至 2400 万像素以内。");
    return { file, url, type };
  } catch (error) { URL.revokeObjectURL(url); throw error; }
}
async function selectFile(field) {
  const el = $(field + "-file"), file = el.files[0];
  if (!file) return;
  el.value = "";
  const token = ++state.validating[field];
  state.busyFiles.add(field);
  errorFor(field); renderAvailability();
  try {
    const selected = await validateFile(file);
    if (token !== state.validating[field]) { release(selected); return; }
    release(state[field]);
    onDraftChange();
    state[field] = selected;
    if (field === "garment") { Object.assign(selected, { name:"我上传的 T 恤", source:"本人上传" }); state.tab = "upload"; }
    $("consent").checked = false;
    notify(field === "person" ? "我的照片已选择" : "商品图已选择");
  } catch (error) {
    if (token === state.validating[field]) errorFor(field, (field === "person" ? "我的照片：" : "商品图：") + error.message);
  } finally {
    if (token === state.validating[field]) {
      state.busyFiles.delete(field);
      renderInputs();
    }
  }
}
function selectGarment(id) {
  const g = state.garments.find((item) => item.id === id);
  if (!g) return;
  state.validating.garment++; state.busyFiles.delete("garment"); errorFor("garment");
  if (id !== state.garment?.id) {
    onDraftChange(); release(state.garment);
    state.garment = { id:g.id, name:garmentName(g), url:g.image, source:g.source, sourceUrl:g.sourceUrl };
    $("consent").checked = false;
  }
  renderInputs();
  $("catalog").querySelector(`[data-garment="${CSS.escape(id)}"]`)?.focus({ preventScroll:true });
  notify("已选 " + state.garment.name);
}
async function generate() {
  if ($("generate").disabled) return;
  const generation = state.generation, revision = state.draftRevision, person = state.person, garment = state.garment;
  state.submitting = true; state.warning = ""; renderAvailability();
  try {
    const id = globalThis.crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2,"0")).join("");
    const form = new FormData();
    form.set("operationId", id); form.set("consentVersion", state.consentVersion);
    if (person.id) form.set("personImageId", person.id);
    else form.set("person", person.file, "person-image");
    if (garment.id) form.set("garmentId", garment.id);
    else {
      let file = garment.file;
      if (!file) {
        const saved = await fetch(garment.url, {cache:"no-store"});
        if (!saved.ok) throw Error("商品原图暂时无法读取，请重新选择商品图。");
        file = await saved.blob();
      }
      form.set("garment", file, "garment-image");
    }
    if (generation !== state.generation) return;
    if (revision !== state.draftRevision) { state.submitting = false; renderAvailability(); return; }
    const ownedUrls = [];
    const thumb = (image) => {
      if (!image.file) return image.url;
      const url = URL.createObjectURL(image.file); ownedUrls.push(url); return url;
    };
    state.pending = { id, form, revision, input: { person:thumb(person), garment:thumb(garment) }, ownedUrls };
    pendingId(id); renderStatus();
    await sendPending();
  } catch (error) {
    if (generation !== state.generation) return;
    state.submitting = false; state.warning = error.message; renderAvailability();
  }
}
async function sendPending() {
  const operation = state.pending, generation = state.generation;
  state.submitting = true; renderAvailability();
  try {
    const { job } = await api("/api/tryons", { method:"POST", body:operation.form });
    if (generation !== state.generation || operation !== state.pending) return;
    clearPending(); state.submitting = false; state.warning = "";
    const same = operation.revision === state.draftRevision;
    watchJob(job, same, same);
    notify(statusWords(job)[0]);
  } catch (error) {
    if (generation !== state.generation || operation !== state.pending) return;
    state.submitting = false;
    if ((error.status && error.status < 500) || error.code === "SERVICE_DISABLED") {
      clearPending();
      if (error.code === "SERVICE_DISABLED") state.live = false;
      state.warning = error.message;
      if (error.code === "ACTIVE_JOB") {
        const session = await api("/api/session").catch(() => null);
        if (generation !== state.generation) return;
        if (session?.job) watchJob(session.job, false, false);
      }
    } else state.warning = "网络或服务未返回完整响应，原操作标识已保留。";
    renderAvailability();
  }
}
async function recoverPending() {
  if (state.submitting || !state.pending) return;
  const operation = state.pending, generation = state.generation;
  state.submitting = true; renderAvailability();
  try {
    const { job } = await api("/api/session");
    if (generation !== state.generation || operation !== state.pending) return;
    if (job?.operationId === operation.id) {
      clearPending(); state.submitting = false; state.warning = "";
      const same = operation.revision === undefined ? !state.draftRevision : operation.revision === state.draftRevision;
      watchJob(job, same, same);
    } else if (operation.form) {
      await sendPending();
    } else {
      state.submitting = false; renderAvailability();
      openDialog("未找到原操作的任务", "<p>刷新后未提交的原图已从浏览器内存移除。可继续核对，或重新选图。重新生成可能产生新任务。</p><div class='option-row'>" + button("close","继续等待","","soft-button") + button("abandon","重新选图","","soft-button") + "</div>");
    }
  } catch {
    if (generation !== state.generation) return;
    state.submitting = false; state.warning = "暂时无法连接，请联网后再核对。"; renderAvailability();
  }
}
function openDialog(title, content, large = false) {
  const dialog = $("modal");
  if (!dialog.open) modalOpener = document.activeElement;
  $("modal-title").textContent = title;
  $("modal-body").innerHTML = content;
  dialog.classList.toggle("lightbox", large);
  if (!dialog.open) dialog.showModal();
  $("modal-close").focus();
}
function imageDialog(src, title, caption, extra = "", onload) {
  openDialog(title, '<div id="dialog-picture"></div><p class="small" id="dialog-caption"></p>' + extra, true);
  $("dialog-caption").textContent = caption;
  const host = $("dialog-picture");
  function load() {
    const img = new Image(); img.alt = title;
    img.onload = () => { if (host.isConnected && $("modal").open) onload?.(); };
    img.onerror = () => {
      if (!host.isConnected) return;
      host.innerHTML = "<p>图片暂时无法显示。</p>";
      const retry = document.createElement("button"); retry.className = "soft-button"; retry.textContent = "重新加载图片"; retry.onclick = load; host.append(retry);
    };
    host.replaceChildren(img); img.src = src;
  }
  load();
}
function showDemo(original = false) {
  if (!state.demo) return;
  if (!demoDialog) { demoDialog = true; demoCounted = false; }
  const choices = `<div class="option-row"><button class="choice" data-action="demo-result" aria-pressed="${!original}">示例效果</button><button class="choice" data-action="demo-person" aria-pressed="${original}">示例模特原照</button></div>`;
  imageDialog(original ? demoPerson : demoResult, original ? "示例模特原照" : "示例效果", "固定示例 · 基础圆领 T 恤，白色 / 灰蓝色 / 黑色", choices, () => {
    if (!original && !demoCounted) {
      demoCounted = true;
      api("/api/demo/viewed",{method:"POST"}).catch(() => {});
    }
  });
}
function showGarment(g) {
  if (!g) return;
  let link = "";
  if (g.sourceUrl) {
    try {
      const url = new URL(g.sourceUrl);
      if (["https:","http:"].includes(url.protocol)) link = `<a href="${escape(url.href)}" target="_blank" rel="noreferrer" class="text-button">查看商品来源</a>`;
    } catch { /* The source text remains available. */ }
  }
  imageDialog(g.url, g.name, "商品来源 · " + (g.source || "精选商品"), link);
}
async function saveFeedback() {
  const job = state.job, draft = state.feedbackDraft;
  if (!draft || !job?.viewed || state.savingFeedback) return;
  state.savingFeedback = true; renderFeedback();
  try {
    const data = await api(`/api/tryons/${encodeURIComponent(job.id)}/feedback`, { method:"PUT", headers:{"Content-Type":"application/json"}, body:JSON.stringify(draft) });
    if (state.job?.id !== job.id) return;
    state.job.feedback = data.job?.feedback ?? null;
    state.feedbackDraft = null; state.warning = "";
    notify("反馈已保存");
  } catch (error) {
    if (state.job?.id === job.id) state.warning = error.message;
  } finally {
    if (state.job?.id === job.id) { state.savingFeedback = false; renderFeedback(); renderStatus(); }
  }
}
function chooseSource(tab) {
  state.tab = tab;
  renderCatalog();
}
function focusGarments() {
  $("choose-section").scrollIntoView({block:"nearest"});
  const el = state.tab === "catalog" ? $("catalog").querySelector("button") || $("upload-tab") : $("garment-choose");
  el.focus({preventScroll:true});
}
function privacy() {
  if (state.provider === "volcengine") {
    openDialog("图片处理说明", "<p>点击生成后，两张图片会由本站服务器发送至火山引擎图片换装 V2，用来生成一张上衣试穿图。未提交的本地图片只在浏览器中预览。</p><p>本站资料自会话建立起保留 24 小时，可以通过「清除资料」提前删除。火山引擎侧的数据处理和保存按其服务条款执行。本站清除操作只作用于本站保存的数据。</p>");
    return;
  }
  openDialog("图片处理说明", "<h3>发送图片与用途</h3><p>选衣和上传后的预览都在本机完成。点击生成时，本应用将本人照和商品图交给 FASHN AI，用于本次圆领短袖 T 恤的正面试穿预览。未提交的本地图片在刷新后丢失。</p><h3>保留与清除</h3><p>本应用从会话建立起保留资料 24 小时。到期立即停止访问，私有文件在其后 1 小时内清理。点击「清除资料」可以提前撤销访问并删除本站的图片、任务和反馈。</p><p>本接入使用 base64 传图。FASHN 的输入处理副本通常在请求完成后清理，另有一天自动清理兜底。输出可获取 60 分钟，请求记录按其独立规则保留。</p>");
}
const actions = {
  demo: () => showDemo(), "demo-result": () => showDemo(), "demo-person": () => showDemo(true),
  close: () => $("modal").close(), "reload-preview": () => renderPreview(true),
  "garment-zoom": () => showGarment(state.garment),
  "job-garment": () => {
    const job = state.job; if (!job) return;
    const entry = state.garments.find((g) => g.id === job.garmentId);
    showGarment({ url:job.garmentUrl, name:job.garmentName, source:entry?.source || (job.garmentId ? "精选商品" : "本人上传"), sourceUrl:entry?.sourceUrl });
  },
  "result-zoom": () => { if (state.job) imageDialog(state.original ? state.job.personUrl : state.job.resultUrl, state.original ? "我的原照" : "试穿效果", state.job.garmentName); },
  "compare-result": () => { state.original = false; renderPreview(); $("preview-bottom").querySelector('[data-action="compare-result"]')?.focus({preventScroll:true}); },
  "compare-person": () => { state.original = true; renderPreview(); $("preview-bottom").querySelector('[data-action="compare-person"]')?.focus({preventScroll:true}); },
  "next-garment": () => {
    onDraftChange(); release(state.garment); state.garment = null; $("consent").checked = false;
    renderInputs(); focusGarments(); notify("已保留本人照片，请选择下一件商品");
  },
  "change-garment": () => { if (state.tab === "upload") $("garment-file").click(); else focusGarments(); },
  "change-person": () => $("person-file").click(),
  "remove-person": () => {
    state.validating.person++; state.busyFiles.delete("person"); onDraftChange(); release(state.person); state.person = null; $("consent").checked = false;
    errorFor("person"); renderInputs(); $("person-choose").focus(); notify("已移除本人照片");
  },
  "show-task": () => { state.showJob = true; renderPreview(); renderStatus(); $("preview").scrollIntoView({block:"start"}); $("preview-title").focus({preventScroll:true}); },
  "sync-view": () => { state.warning = ""; if (state.job) recordView(state.job); },
  recover: recoverPending,
  abandon: () => { clearPending(); state.warning = ""; $("modal").close(); renderAvailability(); focusGarments(); },
  "init-retry": () => init(),
  "save-feedback": saveFeedback,
  "unlock-retry": () => openDialog("重新发起试穿？","<p>原任务可能仍在处理。重新生成将创建一次新任务，并可能使用新的试穿名额。</p><div class='option-row'>" + button("close","继续等待","","soft-button") + button("confirm-retry","准备新任务","","soft-button") + "</div>"),
  "confirm-retry": () => { state.retryUnlocked = true; state.showJob = false; $("modal").close(); renderPreview(); renderAvailability(); focusGarments(); },
  "clear-session": async () => {
    const confirm = $("modal-body").querySelector('[data-action="clear-session"]');
    if (confirm.disabled) return;
    confirm.disabled = true;
    try { await api("/api/session",{method:"DELETE"}); await resetLocal("本次试衣资料已清除。"); notify("资料已清除"); }
    catch { confirm.disabled = false; $("modal-body").querySelector(".error").textContent = "清除失败，请检查网络后重试。"; }
  }
};
document.addEventListener("click", (e) => {
  const target = e.target.closest("button");
  if (!target || target.disabled) return;
  if (target.dataset.garment) selectGarment(target.dataset.garment);
  else if (target.dataset.field && state.job?.viewed) {
    const field = target.dataset.field, value = target.dataset.value;
    const draft = { ...(state.feedbackDraft || state.job.feedback || {}) };
    draft[field] = draft[field] === value ? null : value;
    state.feedbackDraft = draft;
    renderFeedback();
    $("feedback").querySelector(`[data-field="${field}"][data-value="${CSS.escape(value)}"]`)?.focus({preventScroll:true});
  } else actions[target.dataset.action]?.();
});
$("catalog-tab").onclick = () => chooseSource("catalog");
$("upload-tab").onclick = () => chooseSource("upload");
for (const field of ["person","garment"]) {
  $(field + "-choose").onclick = () => $(field + "-file").click();
  $(field + "-file").onchange = () => selectFile(field);
}
$("generate").onclick = generate;
$("consent").onchange = renderAvailability;
$("privacy-btn").onclick = privacy;
$("guide-btn").onclick = () => openDialog("使用指南","<h3>1. 选一件圆领短袖 T 恤</h3><p>从精选商品中点选款色，或上传单件正面平铺、挂拍商品图。避开多件拼图和模特上身图。</p><h3>2. 选择我的照片</h3><p>使用一位成年人的正面全身照或上衣完整的半身照。肩部、胸部和腰部清晰，双臂尽量不遮挡。</p><h3>3. 生成并对照</h3><p>确认图片使用权后生成，打开大图对照原照和商品。AI 预览用于判断款式和整体观感，颜色和细节可能有偏差。</p><p class='small'>支持 JPG、PNG、WebP，每张最多 10 MiB 和 2400 万像素。未提交的图片仅在本机内存中预览，刷新后需重新选择。</p>");
$("clear-btn").onclick = () => openDialog("清除我的试衣资料？","<p>这将清除本次的本人照片、自上传商品、试穿结果和关联反馈。清除后无法恢复。</p><p class='error' role='alert'></p><div class='option-row'>" + button("close","取消","","soft-button") + button("clear-session","确认清除","","primary") + "</div>");
$("modal-close").onclick = () => $("modal").close();
$("modal").addEventListener("click", (event) => {
  if (event.target !== $("modal")) return;
  const {left, right, top, bottom} = event.target.getBoundingClientRect();
  if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) event.target.close();
});
$("modal").addEventListener("close", () => {
  demoDialog = false; demoCounted = false; $("modal-body").replaceChildren();
  if (modalOpener?.isConnected) modalOpener.focus({preventScroll:true});
});
window.addEventListener("online", () => { if (active()) pollJob(state.job.id, 10); else if (!state.consentVersion) init(); });
window.addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });
init();
