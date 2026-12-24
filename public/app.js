(() => {
  "use strict";

  const CACHE_KEY = "accountant_tele_v2_bootstrap";
  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;

  if (tg) {
    tg.ready();
    tg.expand();
    const syncTheme = () => {
      document.documentElement.classList.toggle("dark", tg.colorScheme === "dark");
    };
    syncTheme();
    if (typeof tg.onEvent === "function") {
      tg.onEvent("themeChanged", syncTheme);
    }
  }

  function haptic(type = "light") {
    try {
      if (tg && tg.HapticFeedback) {
        if (type === "success" || type === "error") {
          tg.HapticFeedback.notificationOccurred(type);
        } else {
          tg.HapticFeedback.impactOccurred(type);
        }
      }
    } catch {
      // Ignore outside Telegram
    }
  }

  // ==================== STATE ====================
  const state = {
    today: "",
    user: null,
    aiUsage: { used: 0, limit: 0 },
    subscription: null,
    teamUsers: null,
    people: [],
    balances: [],
    bank: null,
    // Quick entry tab
    amount: 0,
    kind: "lend",
    selectedPersonIds: new Set(),
    newPersonNames: [],
    splitMode: "none",
    includeMe: true,
    quickPhotoFile: null,
    // Debts detail tab
    activePersonId: null,
    activePersonDetail: null,
    editingEntry: null,
    viewingPhotoEntry: null,
    pendingPhotoEntryId: null,
    photoVersion: 1,
    mergingSourcePerson: null,
    renamingPerson: null,
    // Settle tab
    settlePersonId: null,
    settleMonth: "all",
    settlePreview: null,
    issuedSettlement: null,
  };

  // ==================== HELPERS ====================
  function formatMoney(num) {
    const rounded = Math.round(Math.abs(Number(num) || 0));
    return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ".") + "đ";
  }

  function formatDigits(num) {
    const rounded = Math.round(Math.abs(Number(num) || 0));
    if (!rounded) return "";
    return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  }

  function formatDateShort(yyyyMmDd) {
    if (!yyyyMmDd || !/^\d{4}-\d{2}-\d{2}$/.test(yyyyMmDd)) return yyyyMmDd || "";
    const [y, m, d] = yyyyMmDd.split("-");
    const curYear = (state.today || "").slice(0, 4);
    return y === curYear ? `${d}/${m}` : `${d}/${m}/${y}`;
  }

  function capitalizeSentence(text) {
    const s = String(text || "").trim();
    if (!s) return "";
    return s.charAt(0).toLocaleUpperCase("vi-VN") + s.slice(1);
  }

  function defaultKindLabel(kind) {
    switch (kind) {
      case "lend":
        return "Chi hộ";
      case "borrow":
        return "Mình nợ";
      case "payment_in":
        return "Họ đã trả";
      case "payment_out":
        return "Mình đã trả";
      default:
        return "Giao dịch";
    }
  }

  function entryDisplayTitle(entry) {
    return entry.note && entry.note.trim()
      ? capitalizeSentence(entry.note)
      : defaultKindLabel(entry.kind);
  }

  function entryRoleSubtitle(entry) {
    const name = entry.person_name || "";
    switch (entry.kind) {
      case "lend":
        return `${name} nợ bạn`;
      case "borrow":
        return `Bạn nợ ${name}`;
      case "payment_in":
        return `${name} đã trả bạn`;
      case "payment_out":
        return `Bạn đã trả ${name}`;
      default:
        return defaultKindLabel(entry.kind);
    }
  }

  function entryDelta(kind, amount) {
    if (kind === "lend" || kind === "payment_out") return amount;
    return -amount;
  }

  function plainEntryText(name, kind, amount) {
    const money = formatMoney(amount);
    switch (kind) {
      case "lend":
        return `${name} nợ bạn ${money}`;
      case "borrow":
        return `Bạn nợ ${name} ${money}`;
      case "payment_in":
        return `${name} đã trả bạn ${money}`;
      case "payment_out":
        return `Bạn đã trả ${name} ${money}`;
      default:
        return `${name}: ${money}`;
    }
  }

  function plainBalanceText(name, net) {
    if (net > 0) return `${name} nợ bạn ${formatMoney(net)}`;
    if (net < 0) return `Bạn nợ ${name} ${formatMoney(-net)}`;
    return `${name}: đã cân bằng`;
  }

  function computeEqualSplit(total, count, includeMe) {
    if (count <= 0 || total <= 0) return [];
    if (includeMe) {
      const share = Math.floor(total / (count + 1));
      return new Array(count).fill(share);
    }
    const base = Math.floor(total / count);
    const rem = total - base * count;
    return Array.from({ length: count }, (_, idx) => (idx === 0 ? base + rem : base));
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  let toastTimer = null;
  function showToast(message, actionLabel, onAction) {
    const toast = document.getElementById("toast");
    const textEl = document.getElementById("toast-text");
    const btnEl = document.getElementById("toast-action");
    textEl.textContent = message;
    if (actionLabel && typeof onAction === "function") {
      btnEl.textContent = actionLabel;
      btnEl.classList.remove("hidden");
      btnEl.onclick = () => {
        hideToast();
        onAction();
      };
    } else {
      btnEl.classList.add("hidden");
      btnEl.onclick = null;
    }
    toast.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, actionLabel ? 6000 : 2800);
  }

  function hideToast() {
    document.getElementById("toast").classList.add("hidden");
  }

  function showAuthBanner(msg) {
    const banner = document.getElementById("auth-banner");
    if (!msg) {
      banner.classList.add("hidden");
      banner.textContent = "";
    } else {
      banner.textContent = msg;
      banner.classList.remove("hidden");
    }
  }

  // ==================== API CLIENT ====================
  function getInitData() {
    return tg && tg.initData ? tg.initData : "";
  }

  async function apiRequest(path, options = {}) {
    const initData = getInitData();
    const headers = new Headers(options.headers || {});
    if (initData) {
      headers.set("X-Telegram-Init-Data", initData);
    }
    if (options.json !== undefined) {
      headers.set("Content-Type", "application/json");
    }

    const res = await fetch(path, {
      method: options.method || "GET",
      headers,
      body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
    });

    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (res.status === 401) {
      showAuthBanner("Phiên xác thực Telegram chưa hợp lệ. Hãy mở Mini App trực tiếp từ nút trong Bot Telegram.");
      throw new Error(data.error || "Unauthorized");
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `Lỗi máy chủ (${res.status})`);
    }
    showAuthBanner("");
    return data;
  }

  function saveBootstrapCache(data) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(data));
    } catch {
      // Ignore storage quota errors
    }
  }

  function loadBootstrapCache() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function applyBootstrap(data) {
    if (!data) return;
    if (data.today) {
      state.today = data.today;
      const dateInput = document.getElementById("date-input");
      if (!dateInput.value) dateInput.value = data.today;
    }
    if (data.user) state.user = data.user;
    if (data.aiUsage) state.aiUsage = data.aiUsage;
    if (data.subscription !== undefined) state.subscription = data.subscription;
    if (data.teamUsers !== undefined) state.teamUsers = data.teamUsers;
    if (Array.isArray(data.people)) state.people = data.people;
    if (Array.isArray(data.balances)) state.balances = data.balances;
    if (data.bank !== undefined) state.bank = data.bank;

    renderPeopleChips();
    renderSplitCard();
    renderDebtsList();
    renderSettlePersonSelect();
    renderSettingsTab();
  }

  async function refreshBootstrap() {
    try {
      const data = await apiRequest("/api/app/bootstrap");
      saveBootstrapCache(data);
      applyBootstrap(data);
    } catch (err) {
      if (!getInitData()) {
        showAuthBanner("Hãy mở Mini App từ nút 'Mở Sổ' trong Bot Telegram để xác thực bảo mật.");
      } else {
        showToast(err.message || "Không tải được dữ liệu");
      }
    }
  }

  // ==================== TAB NAVIGATION ====================
  function switchTab(tabName) {
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    document.querySelectorAll(".tab-item").forEach((b) => b.classList.remove("active"));
    const panel = document.getElementById(`tab-${tabName}`);
    const btn = document.querySelector(`.tab-item[data-tab="${tabName}"]`);
    if (panel) panel.classList.add("active");
    if (btn) btn.classList.add("active");

    if (tabName === "settle" && !state.settlePreview) {
      loadSettlePreview();
    }
  }

  // ==================== TAB 1: GHI NHANH ====================
  const amountInput = document.getElementById("amount-input");

  function setAmount(val) {
    state.amount = Math.max(0, Math.min(999_999_999, Math.round(Number(val) || 0)));
    amountInput.value = formatDigits(state.amount);
    renderSplitCard();
  }

  amountInput.addEventListener("input", () => {
    const digits = amountInput.value.replace(/[^\d]/g, "");
    state.amount = digits ? Number(digits) : 0;
    amountInput.value = formatDigits(state.amount);
    renderSplitCard();
  });

  document.querySelectorAll("[data-amt-add]").forEach((btn) => {
    btn.addEventListener("click", () => {
      haptic("light");
      setAmount(state.amount + Number(btn.dataset.amtAdd));
    });
  });

  document.querySelectorAll("[data-amt-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      haptic("light");
      if (btn.dataset.amtAction === "k000") {
        if (state.amount > 0) setAmount(state.amount * 1000);
      } else if (btn.dataset.amtAction === "clear") {
        setAmount(0);
      }
    });
  });

  document.querySelectorAll(".kind-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      haptic("light");
      state.kind = btn.dataset.kind;
      document.querySelectorAll(".kind-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderSplitCard();
    });
  });

  function getSelectedPeopleList() {
    const selected = [];
    for (const p of state.people) {
      if (state.selectedPersonIds.has(p.id)) {
        selected.push({ id: p.id, name: p.name, isNew: false });
      }
    }
    for (const name of state.newPersonNames) {
      selected.push({ id: null, name, isNew: true });
    }
    return selected;
  }

  function renderPeopleChips() {
    const container = document.getElementById("people-chips");
    container.textContent = "";

    for (const p of state.people) {
      const chip = el("button", "chip", p.name);
      chip.type = "button";
      if (state.selectedPersonIds.has(p.id)) chip.classList.add("selected");
      chip.addEventListener("click", () => {
        haptic("light");
        if (state.selectedPersonIds.has(p.id)) {
          state.selectedPersonIds.delete(p.id);
        } else {
          state.selectedPersonIds.add(p.id);
        }
        renderPeopleChips();
        renderSplitCard();
      });
      container.appendChild(chip);
    }

    for (const name of state.newPersonNames) {
      const chip = el("button", "chip selected", `${name} (mới) ×`);
      chip.type = "button";
      chip.addEventListener("click", () => {
        state.newPersonNames = state.newPersonNames.filter((n) => n !== name);
        renderPeopleChips();
        renderSplitCard();
      });
      container.appendChild(chip);
    }

    const totalSelected = state.selectedPersonIds.size + state.newPersonNames.length;
    document.getElementById("selected-count").textContent = `${totalSelected} người`;
  }

  document.getElementById("add-new-person-btn").addEventListener("click", () => {
    const input = document.getElementById("new-person-input");
    const name = input.value.trim().replace(/\s+/g, " ");
    if (!name) return;
    if (!state.newPersonNames.includes(name)) {
      state.newPersonNames.push(name);
    }
    input.value = "";
    haptic("light");
    renderPeopleChips();
    renderSplitCard();
  });

  document.querySelectorAll("#split-mode-row .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      haptic("light");
      state.splitMode = btn.dataset.split;
      document
        .querySelectorAll("#split-mode-row .seg-btn")
        .forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderSplitCard();
    });
  });

  document.getElementById("include-me-checkbox").addEventListener("change", (ev) => {
    state.includeMe = ev.target.checked;
    renderSplitCard();
  });

  function renderSplitCard() {
    const card = document.getElementById("split-card");
    const includeRow = document.getElementById("include-me-row");
    const preview = document.getElementById("split-preview");
    const selected = getSelectedPeopleList();

    if (selected.length === 0 || state.amount <= 0) {
      card.classList.add("hidden");
      return;
    }

    card.classList.remove("hidden");
    includeRow.classList.toggle("hidden", state.splitMode !== "equal");
    preview.textContent = "";

    const amounts =
      state.splitMode === "equal"
        ? computeEqualSplit(state.amount, selected.length, state.includeMe)
        : selected.map(() => state.amount);

    selected.forEach((person, idx) => {
      const share = amounts[idx] || 0;
      const line = el("div", "", `• ${plainEntryText(person.name, state.kind, share)}`);
      preview.appendChild(line);
    });
  }

  // ==================== BILL PHOTO HELPERS ====================
  function compressImageIfNeeded(file) {
    return new Promise((resolve) => {
      if (!file || !file.type.startsWith("image/") || file.size <= 1_400_000) {
        resolve(file);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const maxDim = 1600;
          let { width, height } = img;
          if (width > maxDim || height > maxDim) {
            if (width >= height) {
              height = Math.round((height * maxDim) / width);
              width = maxDim;
            } else {
              width = Math.round((width * maxDim) / height);
              height = maxDim;
            }
          }
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, width, height);
          canvas.toBlob(
            (blob) => resolve(blob || file),
            "image/jpeg",
            0.85,
          );
        };
        img.onerror = () => resolve(file);
        img.src = reader.result;
      };
      reader.onerror = () => resolve(file);
      reader.readAsDataURL(file);
    });
  }

  function buildEntryPhotoUrl(entryId) {
    const q = new URLSearchParams({
      initData: getInitData(),
      v: String(state.photoVersion),
    });
    return `/api/app/entries/${entryId}/photo?${q.toString()}`;
  }

  async function uploadPhotoForEntry(entryId, file) {
    const compressed = await compressImageIfNeeded(file);
    const form = new FormData();
    form.append("photo", compressed, `bill-${entryId}.jpg`);
    const res = await apiRequest(`/api/app/entries/${entryId}/photo`, {
      method: "POST",
      body: form,
    });
    state.photoVersion += 1;
    return res.entry;
  }

  // Quick-tab optional bill photo picker
  const quickPhotoFileInput = document.getElementById("quick-photo-file");
  document.getElementById("quick-pick-photo-btn").addEventListener("click", () => {
    quickPhotoFileInput.click();
  });
  quickPhotoFileInput.addEventListener("change", () => {
    const file = quickPhotoFileInput.files && quickPhotoFileInput.files[0];
    if (!file) return;
    state.quickPhotoFile = file;
    const url = URL.createObjectURL(file);
    document.getElementById("quick-photo-img").src = url;
    document.getElementById("quick-photo-preview").classList.remove("hidden");
  });
  document.getElementById("quick-clear-photo-btn").addEventListener("click", () => {
    state.quickPhotoFile = null;
    quickPhotoFileInput.value = "";
    document.getElementById("quick-photo-preview").classList.add("hidden");
  });

  // Existing-entry bill photo picker (attach later or replace)
  const entryPhotoFileInput = document.getElementById("entry-photo-file");
  function triggerAttachPhotoForEntry(entryId) {
    state.pendingPhotoEntryId = entryId;
    entryPhotoFileInput.value = "";
    entryPhotoFileInput.click();
  }
  entryPhotoFileInput.addEventListener("change", async () => {
    const file = entryPhotoFileInput.files && entryPhotoFileInput.files[0];
    const entryId = state.pendingPhotoEntryId;
    state.pendingPhotoEntryId = null;
    if (!file || !entryId) return;

    showToast("Đang tải ảnh bill lên...");
    try {
      const updated = await uploadPhotoForEntry(entryId, file);
      haptic("success");
      showToast("Đã gắn ảnh bill thành công!");
      if (state.activePersonId) {
        await openPersonDetail(state.activePersonId);
      }
      if (state.viewingPhotoEntry && state.viewingPhotoEntry.id === entryId && updated) {
        openPhotoLightbox(updated);
      }
    } catch (err) {
      haptic("error");
      showToast(err.message || "Không tải được ảnh bill");
    }
  });

  // Bill photo lightbox viewer
  function openPhotoLightbox(entry) {
    state.viewingPhotoEntry = entry;
    const modal = document.getElementById("photo-modal");
    const img = document.getElementById("photo-modal-img");
    const loading = document.getElementById("photo-loading");
    const meta = document.getElementById("photo-modal-meta");

    const notePart = entry.note ? ` — ${entry.note}` : "";
    meta.textContent = `${plainEntryText(entry.person_name, entry.kind, entry.amount)}${notePart} (${formatDateShort(entry.entry_date)})`;
    img.classList.add("hidden");
    loading.classList.remove("hidden");
    loading.textContent = "Đang tải ảnh từ Telegram...";
    modal.classList.remove("hidden");

    img.onload = () => {
      loading.classList.add("hidden");
      img.classList.remove("hidden");
    };
    img.onerror = () => {
      loading.textContent = "Không tải được ảnh bill.";
    };
    img.src = buildEntryPhotoUrl(entry.id);
  }

  function closePhotoLightbox() {
    state.viewingPhotoEntry = null;
    document.getElementById("photo-modal").classList.add("hidden");
  }

  document.getElementById("close-photo-modal").addEventListener("click", closePhotoLightbox);
  document.getElementById("replace-photo-btn").addEventListener("click", () => {
    if (state.viewingPhotoEntry) {
      triggerAttachPhotoForEntry(state.viewingPhotoEntry.id);
    }
  });
  document.getElementById("remove-photo-btn").addEventListener("click", async () => {
    if (!state.viewingPhotoEntry) return;
    const target = state.viewingPhotoEntry;
    try {
      await apiRequest(`/api/app/entries/${target.id}/photo`, { method: "DELETE" });
      haptic("light");
      closePhotoLightbox();
      if (state.activePersonId) {
        await openPersonDetail(state.activePersonId);
      }
      showToast("Đã gỡ ảnh bill khỏi khoản này");
    } catch (err) {
      showToast(err.message || "Không gỡ được ảnh");
    }
  });

  document.getElementById("save-entry-btn").addEventListener("click", async () => {
    const selected = getSelectedPeopleList();
    if (state.amount <= 0) {
      showToast("Vui lòng nhập số tiền lớn hơn 0đ");
      haptic("error");
      return;
    }
    if (selected.length === 0) {
      showToast("Vui lòng chọn hoặc thêm ít nhất 1 người");
      haptic("error");
      return;
    }

    const btn = document.getElementById("save-entry-btn");
    btn.disabled = true;
    btn.textContent = "Đang lưu...";

    try {
      const note = document.getElementById("note-input").value.trim();
      const entryDate = document.getElementById("date-input").value || state.today;
      const res = await apiRequest("/api/app/entries", {
        method: "POST",
        json: {
          kind: state.kind,
          amount: state.amount,
          amountIsTotal: state.splitMode === "equal",
          split: state.splitMode,
          includeMe: state.includeMe,
          personIds: Array.from(state.selectedPersonIds),
          newPersonNames: state.newPersonNames,
          note,
          entryDate,
        },
      });

      // If user attached an optional bill photo in Ghi nhanh, upload once and link to all created entries
      if (state.quickPhotoFile && res.entries && res.entries.length > 0) {
        btn.textContent = "Đang tải ảnh bill...";
        try {
          const firstUpdated = await uploadPhotoForEntry(
            res.entries[0].id,
            state.quickPhotoFile,
          );
          if (firstUpdated && firstUpdated.photo_file_id && res.entries.length > 1) {
            await Promise.all(
              res.entries.slice(1).map((e) =>
                apiRequest(`/api/app/entries/${e.id}`, {
                  method: "PATCH",
                  json: { photo_file_id: firstUpdated.photo_file_id },
                }),
              ),
            );
          }
        } catch (photoErr) {
          showToast(
            `Đã lưu giao dịch nhưng lỗi tải ảnh: ${photoErr.message || "thử gắn lại trong Công nợ"}`,
          );
        }
      }

      haptic("success");
      applyBootstrap({ people: res.people, balances: res.balances });
      saveBootstrapCache({
        today: state.today,
        people: state.people,
        balances: state.balances,
        bank: state.bank,
      });

      // Reset form cleanly
      setAmount(0);
      state.selectedPersonIds.clear();
      state.newPersonNames = [];
      state.splitMode = "none";
      state.quickPhotoFile = null;
      quickPhotoFileInput.value = "";
      document.getElementById("quick-photo-preview").classList.add("hidden");
      document
        .querySelectorAll("#split-mode-row .seg-btn")
        .forEach((b) => b.classList.toggle("active", b.dataset.split === "none"));
      document.getElementById("note-input").value = "";
      renderPeopleChips();
      renderSplitCard();

      showToast(`Đã lưu ${res.entries.length} giao dịch!`);
    } catch (err) {
      haptic("error");
      showToast(err.message || "Lưu thất bại");
    } finally {
      btn.disabled = false;
      btn.textContent = "Lưu giao dịch";
    }
  });

  // ==================== TAB 2: CÔNG NỢ ====================
  function renderDebtsList() {
    let receivable = 0;
    let payable = 0;
    for (const b of state.balances) {
      if (b.net > 0) receivable += b.net;
      if (b.net < 0) payable += -b.net;
    }
    const netAll = receivable - payable;

    document.getElementById("sum-receivable").textContent = formatMoney(receivable);
    document.getElementById("sum-payable").textContent = formatMoney(payable);
    document.getElementById("sum-net").textContent =
      (netAll >= 0 ? "+" : "-") + formatMoney(Math.abs(netAll));

    const listEl = document.getElementById("balances-list");
    listEl.textContent = "";

    if (state.balances.length === 0) {
      listEl.appendChild(
        el("div", "empty-state", "Hiện không có khoản công nợ nào đang mở."),
      );
      return;
    }

    for (const b of state.balances) {
      const card = el("button", "person-card");
      card.type = "button";

      const left = el("div", "person-left");
      const initial = (b.person_name || "?").trim().slice(0, 1).toUpperCase();
      left.appendChild(el("div", "avatar", initial));

      const meta = el("div", "person-meta");
      meta.appendChild(el("div", "person-name", b.person_name));
      meta.appendChild(
        el(
          "div",
          "person-sub",
          `${plainBalanceText(b.person_name, b.net)} • ${b.open_count} khoản`,
        ),
      );
      left.appendChild(meta);
      card.appendChild(left);

      const badgeClass = b.net > 0 ? "amount-badge pos" : b.net < 0 ? "amount-badge neg" : "amount-badge";
      const badgeText =
        b.net > 0 ? `+${formatMoney(b.net)}` : b.net < 0 ? `-${formatMoney(-b.net)}` : "0đ";
      card.appendChild(el("div", badgeClass, badgeText));

      card.addEventListener("click", () => openPersonDetail(b.person_id));
      listEl.appendChild(card);
    }
  }

  async function openPersonDetail(personId) {
    state.activePersonId = personId;
    document.getElementById("debts-list-view").classList.add("hidden");
    document.getElementById("person-detail-view").classList.remove("hidden");

    const openEl = document.getElementById("person-open-entries");
    openEl.textContent = "";
    openEl.appendChild(el("div", "empty-state", "Đang tải chi tiết..."));

    try {
      const data = await apiRequest(`/api/app/people/${personId}/entries`);
      state.activePersonDetail = data;
      renderPersonDetail(data);
    } catch (err) {
      showToast(err.message || "Không tải được chi tiết");
    }
  }

  function renderPersonDetail(data) {
    const hero = document.getElementById("person-detail-hero");
    hero.textContent = "";

    const openEntries = data.entries.filter((e) => !e.settlement_id);
    const closedEntries = data.entries.filter((e) => Boolean(e.settlement_id));

    const heroRow = el("div", "person-hero-row");
    const heroLeft = el("div");
    heroLeft.appendChild(el("div", "person-hero-name", data.person.name));

    const net = data.totals.net;
    const statusLabel =
      net > 0
        ? `${data.person.name} đang nợ bạn`
        : net < 0
          ? `Bạn đang nợ ${data.person.name}`
          : "Đã cân bằng công nợ";
    heroLeft.appendChild(
      el(
        "div",
        "person-hero-sub",
        `${statusLabel} • ${openEntries.length} khoản đang mở`,
      ),
    );
    heroRow.appendChild(heroLeft);

    const amtClass =
      net > 0
        ? "person-hero-amount pos"
        : net < 0
          ? "person-hero-amount neg"
          : "person-hero-amount";
    const amtText =
      net > 0 ? `+${formatMoney(net)}` : net < 0 ? `-${formatMoney(-net)}` : "0đ";
    heroRow.appendChild(el("div", amtClass, amtText));
    hero.appendChild(heroRow);

    const openContainer = document.getElementById("person-open-entries");
    openContainer.textContent = "";
    if (openEntries.length === 0) {
      openContainer.appendChild(el("div", "empty-state", "Không còn khoản nào đang mở."));
    } else {
      for (const entry of openEntries) {
        openContainer.appendChild(buildEntryCard(entry, true));
      }
    }

    const closedWrap = document.getElementById("person-closed-wrap");
    const closedContainer = document.getElementById("person-closed-entries");
    closedContainer.textContent = "";
    if (closedEntries.length > 0) {
      closedWrap.classList.remove("hidden");
      for (const entry of closedEntries.slice(0, 20)) {
        closedContainer.appendChild(buildEntryCard(entry, false));
      }
    } else {
      closedWrap.classList.add("hidden");
    }
  }

  function buildEntryCard(entry, editable) {
    const delta = entryDelta(entry.kind, entry.amount);
    const isPos = delta >= 0;
    const cardClass = editable
      ? `entry-card ${isPos ? "pos" : "neg"}`
      : "entry-card settled";
    const card = el("div", cardClass);

    const top = el("div", "entry-top");

    // Left: bold capitalized content title + muted subtitle (date • direction)
    const info = el("div", "entry-info");
    info.appendChild(el("div", "entry-title", entryDisplayTitle(entry)));

    const subParts = [formatDateShort(entry.entry_date), entryRoleSubtitle(entry)];
    if (!editable && entry.settlement_id) {
      subParts.push(`Đã chốt #${entry.settlement_id}`);
    }
    info.appendChild(el("div", "entry-sub", subParts.join(" • ")));
    top.appendChild(info);

    // Right: prominent color-coded amount (green for +, red for -)
    const amtText = `${isPos ? "+" : "-"}${formatMoney(Math.abs(delta))}`;
    top.appendChild(
      el("div", `entry-amount ${isPos ? "pos" : "neg"}`, amtText),
    );
    card.appendChild(top);

    const actions = el("div", "entry-actions");

    if (entry.photo_file_id) {
      const viewPhotoBtn = el("button", "entry-btn photo-has", "🖼️ Xem bill");
      viewPhotoBtn.type = "button";
      viewPhotoBtn.addEventListener("click", () => openPhotoLightbox(entry));
      actions.appendChild(viewPhotoBtn);
    } else {
      const addPhotoBtn = el("button", "entry-btn", "📷 Thêm bill");
      addPhotoBtn.type = "button";
      addPhotoBtn.addEventListener("click", () => triggerAttachPhotoForEntry(entry.id));
      actions.appendChild(addPhotoBtn);
    }

    if (editable) {
      const editBtn = el("button", "entry-btn", "✏️ Sửa");
      editBtn.type = "button";
      editBtn.addEventListener("click", () => openEditModal(entry));

      const delBtn = el("button", "entry-btn danger", "🗑️ Xoá");
      delBtn.type = "button";
      delBtn.addEventListener("click", () => deleteEntryWithUndo(entry));

      actions.appendChild(editBtn);
      actions.appendChild(delBtn);
    }

    card.appendChild(actions);

    return card;
  }

  async function deleteEntryWithUndo(entry) {
    try {
      const res = await apiRequest(`/api/app/entries/${entry.id}`, { method: "DELETE" });
      haptic("light");
      applyBootstrap({ people: res.people, balances: res.balances });
      saveBootstrapCache({
        today: state.today,
        people: state.people,
        balances: state.balances,
        bank: state.bank,
      });
      await openPersonDetail(entry.person_id);

      showToast(`Đã xoá khoản ${formatMoney(entry.amount)}`, "Hoàn tác", async () => {
        try {
          const restored = await apiRequest(`/api/app/entries/${entry.id}/restore`, {
            method: "POST",
          });
          applyBootstrap({ people: restored.people, balances: restored.balances });
          saveBootstrapCache({
            today: state.today,
            people: state.people,
            balances: state.balances,
            bank: state.bank,
          });
          if (state.activePersonId === entry.person_id) {
            await openPersonDetail(entry.person_id);
          }
          showToast("Đã khôi phục giao dịch");
        } catch (err) {
          showToast(err.message || "Không khôi phục được");
        }
      });
    } catch (err) {
      showToast(err.message || "Không xoá được");
    }
  }

  function openEditModal(entry) {
    state.editingEntry = entry;
    const personSel = document.getElementById("edit-person");
    personSel.textContent = "";
    for (const p of state.people) {
      const opt = el("option", "", p.name);
      opt.value = String(p.id);
      personSel.appendChild(opt);
    }
    personSel.value = String(entry.person_id);
    document.getElementById("edit-amount").value = formatDigits(entry.amount);
    document.getElementById("edit-kind").value = entry.kind;
    document.getElementById("edit-note").value = entry.note || "";
    document.getElementById("edit-date").value = entry.entry_date || state.today;
    document.getElementById("edit-modal").classList.remove("hidden");
  }

  function closeEditModal() {
    state.editingEntry = null;
    document.getElementById("edit-modal").classList.add("hidden");
  }

  document.getElementById("close-edit-modal").addEventListener("click", closeEditModal);
  document.getElementById("edit-amount").addEventListener("input", (ev) => {
    const digits = ev.target.value.replace(/[^\d]/g, "");
    ev.target.value = digits ? formatDigits(Number(digits)) : "";
  });

  document.getElementById("save-edit-btn").addEventListener("click", async () => {
    if (!state.editingEntry) return;
    const digits = document.getElementById("edit-amount").value.replace(/[^\d]/g, "");
    const amount = Number(digits);
    if (!amount || amount <= 0) {
      showToast("Số tiền phải lớn hơn 0đ");
      return;
    }

    try {
      const newPersonId = Number(document.getElementById("edit-person").value) || state.editingEntry.person_id;
      const res = await apiRequest(`/api/app/entries/${state.editingEntry.id}`, {
        method: "PATCH",
        json: {
          person_id: newPersonId,
          amount,
          kind: document.getElementById("edit-kind").value,
          note: document.getElementById("edit-note").value.trim(),
          entry_date: document.getElementById("edit-date").value,
        },
      });
      haptic("success");
      const pid = state.editingEntry.person_id;
      closeEditModal();
      applyBootstrap({ people: res.people, balances: res.balances });
      saveBootstrapCache({
        today: state.today,
        people: state.people,
        balances: state.balances,
        bank: state.bank,
      });
      await openPersonDetail(pid);
      showToast("Đã cập nhật giao dịch");
    } catch (err) {
      showToast(err.message || "Cập nhật thất bại");
    }
  });

  document.getElementById("back-to-debts-btn").addEventListener("click", () => {
    state.activePersonId = null;
    document.getElementById("person-detail-view").classList.add("hidden");
    document.getElementById("debts-list-view").classList.remove("hidden");
  });

  document.getElementById("refresh-debts-btn").addEventListener("click", () => {
    haptic("light");
    refreshBootstrap();
  });

  document.getElementById("goto-settle-btn").addEventListener("click", () => {
    if (state.activePersonId) {
      state.settlePersonId = state.activePersonId;
      state.settleMonth = "all";
      state.issuedSettlement = null;
      renderSettlePersonSelect();
      switchTab("settle");
      loadSettlePreview();
    }
  });

  // ==================== TAB 3: CHỐT SỔ & CANVAS PNG ====================
  function renderSettlePersonSelect() {
    const sel = document.getElementById("settle-person-select");
    const prev = state.settlePersonId || Number(sel.value) || null;
    sel.textContent = "";

    if (state.balances.length === 0) {
      sel.appendChild(el("option", "", "Không có công nợ mở"));
      state.settlePersonId = null;
      return;
    }

    for (const b of state.balances) {
      const opt = el(
        "option",
        "",
        `${b.person_name} (${b.net >= 0 ? "+" : "-"}${formatMoney(Math.abs(b.net))})`,
      );
      opt.value = String(b.person_id);
      sel.appendChild(opt);
    }

    const exists = state.balances.some((b) => b.person_id === prev);
    state.settlePersonId = exists ? prev : state.balances[0].person_id;
    sel.value = String(state.settlePersonId);
  }

  document.getElementById("settle-person-select").addEventListener("change", (ev) => {
    state.settlePersonId = Number(ev.target.value) || null;
    state.settleMonth = "all";
    state.issuedSettlement = null;
    loadSettlePreview();
  });

  document.getElementById("settle-month-select").addEventListener("change", (ev) => {
    state.settleMonth = ev.target.value || "all";
    state.issuedSettlement = null;
    loadSettlePreview();
  });

  async function loadSettlePreview() {
    const previewBox = document.getElementById("invoice-preview-box");
    const emptyBox = document.getElementById("invoice-empty-box");
    const actionsBox = document.getElementById("invoice-actions");
    const issuedActions = document.getElementById("issued-settlement-actions");
    issuedActions.classList.add("hidden");

    if (!state.settlePersonId) {
      previewBox.classList.add("hidden");
      actionsBox.classList.add("hidden");
      emptyBox.classList.remove("hidden");
      return;
    }

    try {
      const q = new URLSearchParams({
        personId: String(state.settlePersonId),
        month: state.settleMonth || "all",
      });
      const data = await apiRequest(`/api/app/settlement/preview?${q.toString()}`);
      state.settlePreview = data;

      // Populate month selector
      const monthSel = document.getElementById("settle-month-select");
      monthSel.textContent = "";
      const allOpt = el("option", "", "Tất cả khoản đang mở");
      allOpt.value = "all";
      monthSel.appendChild(allOpt);
      for (const m of data.months || []) {
        const [y, mm] = m.month.split("-");
        const opt = el("option", "", `Tháng ${mm}/${y} (${m.count} khoản)`);
        opt.value = m.month;
        monthSel.appendChild(opt);
      }
      monthSel.value = data.month || "all";

      if (!data.entries || data.entries.length === 0) {
        previewBox.classList.add("hidden");
        actionsBox.classList.add("hidden");
        emptyBox.classList.remove("hidden");
        return;
      }

      emptyBox.classList.add("hidden");
      previewBox.classList.remove("hidden");
      actionsBox.classList.remove("hidden");
      renderInvoicePreviewCard(data, null);
    } catch (err) {
      showToast(err.message || "Không tải được phiếu đối soát");
    }
  }

  function renderInvoicePreviewCard(data, issued) {
    const box = document.getElementById("invoice-preview-box");
    box.textContent = "";

    const header = el("div", "invoice-header");
    const title = issued
      ? `PHIẾU ĐỐI SOÁT #${issued.settlement.id}`
      : "XEM TRƯỚC PHIẾU ĐỐI SOÁT";
    header.appendChild(el("div", "invoice-title", title));
    header.appendChild(
      el(
        "div",
        "invoice-sub",
        `${data.person.name} • ${data.periodLabel}`,
      ),
    );
    box.appendChild(header);

    const body = el("div", "invoice-body");

    for (const e of data.entries) {
      const row = el("div", "invoice-line");
      const info = el("div", "invoice-line-info");
      const photoMark = e.photo_file_id ? " 📎" : "";
      info.appendChild(
        el("div", "invoice-line-title", `${entryDisplayTitle(e)}${photoMark}`),
      );
      info.appendChild(
        el(
          "div",
          "invoice-line-sub",
          `${formatDateShort(e.entry_date)} • ${entryRoleSubtitle(e)}`,
        ),
      );

      const delta = entryDelta(e.kind, e.amount);
      const right = el(
        "strong",
        delta >= 0 ? "amount-badge pos" : "amount-badge neg",
        `${delta >= 0 ? "+" : "-"}${formatMoney(Math.abs(delta))}`,
      );
      row.appendChild(info);
      row.appendChild(right);
      body.appendChild(row);
    }

    const totalBox = el("div", "invoice-total-box");
    const net = data.totals.net;
    if (net > 0) {
      totalBox.appendChild(el("span", "", `${data.person.name} chuyển bạn`));
      totalBox.appendChild(el("span", "amount-badge pos", formatMoney(net)));
    } else if (net < 0) {
      totalBox.appendChild(el("span", "", `Bạn cần trả ${data.person.name}`));
      totalBox.appendChild(el("span", "amount-badge neg", formatMoney(-net)));
    } else {
      totalBox.appendChild(el("span", "", "Cân bằng"));
      totalBox.appendChild(el("span", "amount-badge", "0đ"));
    }
    body.appendChild(totalBox);

    // VietQR framed bank card ONLY when net > 0
    if (net > 0 && data.bank) {
      const memo = issued ? issued.memo : data.previewMemo;
      const qrFrame = el("div", "invoice-qr-frame");
      const img = document.createElement("img");
      img.alt = "Mã VietQR thanh toán";
      const proxyQ = new URLSearchParams({
        amount: String(net),
        memo: memo || "Chuyen khoan",
        initData: getInitData(),
      });
      img.src = `/api/app/qr-proxy?${proxyQ.toString()}`;
      qrFrame.appendChild(img);

      const bankGrid = el("div", "bank-grid");
      const rows = [
        ["Ngân hàng", data.bank.bankId],
        ["Số tài khoản", data.bank.accountNo],
        ["Chủ tài khoản", data.bank.accountName],
        ["Số tiền", formatMoney(net)],
        ["Nội dung CK", memo || "Chuyen khoan"],
      ];
      for (const [k, v] of rows) {
        const br = el("div", "bank-row");
        br.appendChild(el("span", "bank-key", k));
        br.appendChild(el("span", "bank-val", v));
        bankGrid.appendChild(br);
      }
      qrFrame.appendChild(bankGrid);
      body.appendChild(qrFrame);
    }

    box.appendChild(body);
  }

  function loadImageBlob(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Không tải được ảnh QR"));
      img.src = url;
    });
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  /**
   * Draw a crisp 2x retina shareable PNG invoice card with framed VietQR + bank details.
   */
  async function renderShareableInvoicePng(issued) {
    const scale = 2;
    const width = 440;
    const pad = 22;
    const entries = issued.entries || [];
    const net = issued.settlement.net;
    const showQr = net > 0 && Boolean(issued.bank);

    let qrImg = null;
    if (showQr) {
      const proxyQ = new URLSearchParams({
        amount: String(net),
        memo: issued.memo || "Chuyen khoan",
        initData: getInitData(),
      });
      try {
        qrImg = await loadImageBlob(`/api/app/qr-proxy?${proxyQ.toString()}`);
      } catch {
        qrImg = null;
      }
    }

    const headerH = 92;
    const rowH = 44;
    const listH = Math.max(1, entries.length) * rowH + 28;
    const totalsH = 74;
    const qrSectionH = showQr ? 395 : 24;
    const footerH = 36;
    const height = headerH + listH + totalsH + qrSectionH + footerH;

    const canvas = document.createElement("canvas");
    canvas.width = width * scale;
    canvas.height = height * scale;
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);

    // Background
    ctx.fillStyle = "#f1f5f9";
    ctx.fillRect(0, 0, width, height);

    // Main card
    drawRoundedRect(ctx, 10, 10, width - 20, height - 20, 18);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.strokeStyle = "#e2e8f0";
    ctx.lineWidth = 1;
    ctx.stroke();

    // Header gradient
    ctx.save();
    drawRoundedRect(ctx, 10, 10, width - 20, headerH, 18);
    ctx.clip();
    const grad = ctx.createLinearGradient(10, 10, width - 10, headerH + 10);
    grad.addColorStop(0, "#1d4ed8");
    grad.addColorStop(1, "#0f766e");
    ctx.fillStyle = grad;
    ctx.fillRect(10, 10, width - 20, headerH);
    ctx.restore();

    // Header text
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 19px system-ui, -apple-system, sans-serif";
    ctx.fillText(`PHIẾU ĐỐI SOÁT #${issued.settlement.id}`, pad + 6, 46);
    ctx.font = "500 13px system-ui, -apple-system, sans-serif";
    ctx.fillStyle = "rgba(255,255,255,0.92)";
    ctx.fillText(
      `Đối tượng: ${issued.settlement.person_name}  •  ${issued.periodLabel}`,
      pad + 6,
      72,
    );

    // Entries list
    let y = 10 + headerH + 24;
    ctx.font = "bold 12px system-ui, -apple-system, sans-serif";
    ctx.fillStyle = "#64748b";
    ctx.fillText("CHI TIẾT CÁC KHOẢN", pad + 6, y);
    y += 16;

    for (const e of entries) {
      y += 20;
      const rawLabel = entryDisplayTitle(e);
      const label =
        rawLabel.length > 30 ? rawLabel.slice(0, 29) + "…" : rawLabel;
      const subLabel = `${formatDateShort(e.entry_date)} • ${entryRoleSubtitle(e)}`;

      ctx.font = "bold 14px system-ui, -apple-system, sans-serif";
      ctx.fillStyle = "#0f172a";
      ctx.fillText(label, pad + 6, y);

      ctx.font = "500 11.5px system-ui, -apple-system, sans-serif";
      ctx.fillStyle = "#64748b";
      ctx.fillText(subLabel, pad + 6, y + 15);

      const delta = entryDelta(e.kind, e.amount);
      const amtStr = `${delta >= 0 ? "+" : "-"}${formatMoney(Math.abs(delta))}`;
      ctx.font = "bold 14.5px system-ui, -apple-system, sans-serif";
      ctx.fillStyle = delta >= 0 ? "#15803d" : "#dc2626";
      ctx.textAlign = "right";
      ctx.fillText(amtStr, width - pad - 6, y + 6);
      ctx.textAlign = "left";

      // Divider
      ctx.strokeStyle = "#f1f5f9";
      ctx.beginPath();
      ctx.moveTo(pad + 6, y + 23);
      ctx.lineTo(width - pad - 6, y + 23);
      ctx.stroke();
      y += 24;
    }

    // Highlighted Net Total Box
    y += 14;
    drawRoundedRect(ctx, pad + 4, y, width - (pad + 4) * 2, 54, 12);
    ctx.fillStyle = net > 0 ? "#f0fdf4" : net < 0 ? "#fef2f2" : "#f8fafc";
    ctx.fill();
    ctx.strokeStyle = net > 0 ? "#bbf7d0" : net < 0 ? "#fecaca" : "#e2e8f0";
    ctx.stroke();

    ctx.font = "600 14px system-ui, -apple-system, sans-serif";
    ctx.fillStyle = "#334155";
    const totalLabel =
      net > 0
        ? `${issued.settlement.person_name} cần chuyển`
        : net < 0
          ? `Bạn cần trả ${issued.settlement.person_name}`
          : "Tổng cấn trừ";
    ctx.fillText(totalLabel, pad + 18, y + 32);

    ctx.font = "800 19px system-ui, -apple-system, sans-serif";
    ctx.fillStyle = net > 0 ? "#15803d" : net < 0 ? "#dc2626" : "#0f172a";
    ctx.textAlign = "right";
    ctx.fillText(formatMoney(Math.abs(net)), width - pad - 18, y + 33);
    ctx.textAlign = "left";

    // Framed VietQR + Bank Info Card (ONLY when net > 0)
    y += 70;
    if (showQr) {
      const frameH = 372;
      drawRoundedRect(ctx, pad + 4, y, width - (pad + 4) * 2, frameH, 14);
      ctx.fillStyle = "#ffffff";
      ctx.fill();
      ctx.strokeStyle = "#cbd5e1";
      ctx.lineWidth = 1.5;
      ctx.stroke();

      if (qrImg) {
        const qrSize = 212;
        ctx.drawImage(qrImg, (width - qrSize) / 2, y + 14, qrSize, qrSize);
      }

      let by = y + 242;
      ctx.strokeStyle = "#e2e8f0";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad + 18, by - 10);
      ctx.lineTo(width - pad - 18, by - 10);
      ctx.stroke();

      const bankRows = [
        ["Ngân hàng", issued.bank.bankId],
        ["Số tài khoản", issued.bank.accountNo],
        ["Chủ tài khoản", issued.bank.accountName],
        ["Số tiền", formatMoney(net)],
        ["Nội dung CK", issued.memo || "Chuyen khoan"],
      ];
      for (const [k, v] of bankRows) {
        ctx.font = "500 13px system-ui, -apple-system, sans-serif";
        ctx.fillStyle = "#64748b";
        ctx.fillText(k, pad + 18, by + 6);
        ctx.font = "bold 13px system-ui, -apple-system, sans-serif";
        ctx.fillStyle = "#0f172a";
        ctx.textAlign = "right";
        ctx.fillText(String(v), width - pad - 18, by + 6);
        ctx.textAlign = "left";
        by += 24;
      }
    }

    // Footer
    ctx.font = "500 11px system-ui, -apple-system, sans-serif";
    ctx.fillStyle = "#94a3b8";
    ctx.textAlign = "center";
    ctx.fillText("Sổ Chi Hộ & Công Nợ • Quét mã bằng mọi app ngân hàng", width / 2, height - 20);
    ctx.textAlign = "left";

    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new Error("Không xuất được ảnh PNG"));
        },
        "image/png",
        0.95,
      );
    });
  }

  document.getElementById("send-invoice-btn").addEventListener("click", async () => {
    if (!state.settlePersonId || !state.settlePreview) return;
    const btn = document.getElementById("send-invoice-btn");
    btn.disabled = true;
    btn.textContent = "Đang tạo phiếu & vẽ ảnh...";

    try {
      // 1. Issue snapshotted settlement
      const issued = await apiRequest("/api/app/settlements", {
        method: "POST",
        json: {
          personId: state.settlePersonId,
          month: state.settleMonth === "all" ? null : state.settleMonth,
        },
      });
      state.issuedSettlement = issued;
      renderInvoicePreviewCard(state.settlePreview, issued);

      // 2. Render crisp PNG invoice on canvas
      const pngBlob = await renderShareableInvoicePng(issued);

      // 3. Upload PNG to Worker -> Telegram sends it to user's chat
      btn.textContent = "Đang gửi vào chat Telegram...";
      const form = new FormData();
      form.append("photo", pngBlob, `phieu-${issued.settlement.id}.png`);
      await apiRequest(`/api/app/settlements/${issued.settlement.id}/send-image`, {
        method: "POST",
        body: form,
      });

      haptic("success");
      document.getElementById("issued-settlement-actions").classList.remove("hidden");
      showToast(`Đã gửi Phiếu #${issued.settlement.id} vào chat Telegram!`);
    } catch (err) {
      haptic("error");
      showToast(err.message || "Không gửi được phiếu");
    } finally {
      btn.disabled = false;
      btn.textContent = "📤 Xuất phiếu & gửi ảnh vào chat";
    }
  });

  document.getElementById("mark-paid-btn").addEventListener("click", async () => {
    if (!state.issuedSettlement) return;
    const id = state.issuedSettlement.settlement.id;
    try {
      const res = await apiRequest(`/api/app/settlements/${id}/pay`, { method: "POST" });
      applyBootstrap({ balances: res.balances });
      if (res.ok) {
        haptic("success");
        state.issuedSettlement = null;
        document.getElementById("issued-settlement-actions").classList.add("hidden");
        showToast(`Đã thanh toán Phiếu #${id}!`);
        await loadSettlePreview();
      } else {
        haptic("error");
        showToast(res.result?.reason || "Phiếu đã lỗi thời và bị huỷ, vui lòng xuất lại.");
        state.issuedSettlement = null;
        document.getElementById("issued-settlement-actions").classList.add("hidden");
        await loadSettlePreview();
      }
    } catch (err) {
      showToast(err.message || "Lỗi xác nhận thanh toán");
    }
  });

  document.getElementById("void-settlement-btn").addEventListener("click", async () => {
    if (!state.issuedSettlement) return;
    const id = state.issuedSettlement.settlement.id;
    try {
      const res = await apiRequest(`/api/app/settlements/${id}/void`, { method: "POST" });
      applyBootstrap({ balances: res.balances });
      state.issuedSettlement = null;
      document.getElementById("issued-settlement-actions").classList.add("hidden");
      showToast(`Đã huỷ Phiếu #${id}`);
      await loadSettlePreview();
    } catch (err) {
      showToast(err.message || "Lỗi huỷ phiếu");
    }
  });

  // ==================== MANAGE PEOPLE MODAL ====================
  function openPeopleModal() {
    state.mergingSourcePerson = null;
    state.renamingPerson = null;
    document.getElementById("merge-panel").classList.add("hidden");
    document.getElementById("rename-panel").classList.add("hidden");
    renderManagePeopleList();
    document.getElementById("people-modal").classList.remove("hidden");
  }

  function closePeopleModal() {
    state.mergingSourcePerson = null;
    state.renamingPerson = null;
    document.getElementById("merge-panel").classList.add("hidden");
    document.getElementById("rename-panel").classList.add("hidden");
    document.getElementById("people-modal").classList.add("hidden");
  }

  function renderManagePeopleList() {
    const container = document.getElementById("manage-people-list");
    container.textContent = "";

    if (state.people.length === 0) {
      container.appendChild(el("div", "empty-state", "Chưa có ai trong danh sách."));
      return;
    }

    for (const p of state.people) {
      const row = el("div", "manage-person-row");
      const top = el("div", "row-between");
      top.appendChild(el("strong", "", p.name));

      const activeCount = Number(p.active_count || 0);
      const openCount = Number(p.open_count || 0);
      const countText =
        activeCount === 0
          ? "0 khoản (có thể xoá)"
          : openCount > 0
            ? `${activeCount} khoản (${openCount} đang mở)`
            : `${activeCount} khoản (đã chốt)`;
      top.appendChild(el("span", "hint-text", countText));
      row.appendChild(top);

      const actions = el("div", "manage-person-actions");

      const renameBtn = el("button", "entry-btn", "✏️ Đổi tên");
      renameBtn.type = "button";
      renameBtn.addEventListener("click", () => openRenamePanel(p));
      actions.appendChild(renameBtn);

      if (state.people.length >= 2) {
        const mergeBtn = el("button", "entry-btn", "🔀 Gộp vào...");
        mergeBtn.type = "button";
        mergeBtn.addEventListener("click", () => openMergePanel(p));
        actions.appendChild(mergeBtn);
      }

      const delBtn = el("button", "entry-btn danger", "🗑️ Xoá");
      delBtn.type = "button";
      delBtn.addEventListener("click", async () => {
        if (activeCount > 0) {
          showToast(
            `"${p.name}" còn ${activeCount} khoản — hãy bấm "Đổi tên" hoặc "Gộp vào..."`,
          );
          haptic("error");
          return;
        }
        try {
          const res = await apiRequest(`/api/app/people/${p.id}`, {
            method: "DELETE",
          });
          haptic("success");
          state.selectedPersonIds.delete(p.id);
          applyBootstrap({ people: res.people, balances: res.balances });
          saveBootstrapCache({
            today: state.today,
            people: state.people,
            balances: state.balances,
            bank: state.bank,
          });
          renderManagePeopleList();
          showToast(`Đã xoá "${p.name}" khỏi danh sách gợi ý`);
        } catch (err) {
          haptic("error");
          showToast(err.message || "Không xoá được");
        }
      });
      actions.appendChild(delBtn);

      row.appendChild(actions);
      container.appendChild(row);
    }
  }

  function openRenamePanel(person) {
    state.renamingPerson = person;
    state.mergingSourcePerson = null;
    document.getElementById("merge-panel").classList.add("hidden");
    document.getElementById("rename-panel-title").textContent = `Đổi tên cho "${person.name}":`;
    const input = document.getElementById("rename-input");
    input.value = person.name;
    document.getElementById("rename-panel").classList.remove("hidden");
    input.focus();
  }

  function openMergePanel(sourcePerson) {
    state.mergingSourcePerson = sourcePerson;
    state.renamingPerson = null;
    document.getElementById("rename-panel").classList.add("hidden");
    const panel = document.getElementById("merge-panel");
    const title = document.getElementById("merge-panel-title");
    const sel = document.getElementById("merge-target-select");
    const aliasChk = document.getElementById("merge-remember-alias");

    title.textContent = `Gộp toàn bộ khoản của "${sourcePerson.name}" vào:`;
    aliasChk.checked = false;
    sel.textContent = "";
    for (const p of state.people) {
      if (p.id === sourcePerson.id) continue;
      const opt = el("option", "", p.name);
      opt.value = String(p.id);
      sel.appendChild(opt);
    }
    panel.classList.remove("hidden");
  }

  document.getElementById("manage-people-btn").addEventListener("click", () => {
    haptic("light");
    openPeopleModal();
  });
  document.getElementById("close-people-modal").addEventListener("click", closePeopleModal);
  document.getElementById("cancel-rename-btn").addEventListener("click", () => {
    state.renamingPerson = null;
    document.getElementById("rename-panel").classList.add("hidden");
  });
  document.getElementById("confirm-rename-btn").addEventListener("click", async () => {
    if (!state.renamingPerson) return;
    const person = state.renamingPerson;
    const nextName = document.getElementById("rename-input").value.trim();
    if (!nextName || nextName === person.name) {
      document.getElementById("rename-panel").classList.add("hidden");
      return;
    }
    try {
      const res = await apiRequest(`/api/app/people/${person.id}`, {
        method: "PATCH",
        json: { name: nextName },
      });
      haptic("success");
      state.renamingPerson = null;
      document.getElementById("rename-panel").classList.add("hidden");
      applyBootstrap({ people: res.people, balances: res.balances });
      saveBootstrapCache({
        today: state.today,
        people: state.people,
        balances: state.balances,
        bank: state.bank,
      });
      renderManagePeopleList();
      showToast(`Đã đổi tên thành "${res.person.name}"`);
    } catch (err) {
      haptic("error");
      showToast(err.message || "Đổi tên thất bại");
    }
  });
  document.getElementById("cancel-merge-btn").addEventListener("click", () => {
    state.mergingSourcePerson = null;
    document.getElementById("merge-panel").classList.add("hidden");
  });
  document.getElementById("confirm-merge-btn").addEventListener("click", async () => {
    if (!state.mergingSourcePerson) return;
    const source = state.mergingSourcePerson;
    const targetPersonId = Number(document.getElementById("merge-target-select").value);
    const rememberAlias = document.getElementById("merge-remember-alias").checked;
    if (!targetPersonId) return;

    try {
      const res = await apiRequest(`/api/app/people/${source.id}/merge`, {
        method: "POST",
        json: { targetPersonId, rememberAlias },
      });
      haptic("success");
      state.selectedPersonIds.delete(source.id);
      state.mergingSourcePerson = null;
      document.getElementById("merge-panel").classList.add("hidden");
      applyBootstrap({ people: res.people, balances: res.balances });
      saveBootstrapCache({
        today: state.today,
        people: state.people,
        balances: state.balances,
        bank: state.bank,
      });
      renderManagePeopleList();
      showToast(`Đã gộp "${source.name}" vào "${res.target.name}"!`);
    } catch (err) {
      haptic("error");
      showToast(err.message || "Gộp thất bại");
    }
  });

  // ==================== TAB 4: CÀI ĐẶT & ADMIN TEAM ====================
  function updateMemoPreview() {
    const nameInput = document.getElementById("set-transfer-name").value.trim();
    const accName = document.getElementById("set-bank-name").value.trim();
    const words = accName.split(/\s+/).filter(Boolean);
    const shortName = nameInput || (words.length ? words[words.length - 1] : "Ban");
    const asciiShort = shortName
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D");
    const titled = asciiShort
      ? asciiShort.charAt(0).toUpperCase() + asciiShort.slice(1).toLowerCase()
      : "Ban";
    document.getElementById("set-memo-preview").textContent =
      `Ví dụ nội dung CK: Minh - Chuyen khoan cho ${titled}`;
  }

  function renderSettingsTab() {
    const u = state.user;
    if (u) {
      const bankSel = document.getElementById("set-bank-id");
      if (u.bank_id && !Array.from(bankSel.options).some((o) => o.value === u.bank_id)) {
        const customOpt = el("option", "", u.bank_id);
        customOpt.value = u.bank_id;
        bankSel.appendChild(customOpt);
      }
      bankSel.value = u.bank_id || "";
      document.getElementById("set-bank-no").value = u.bank_account_no || "";
      document.getElementById("set-bank-name").value = u.bank_account_name || "";
      document.getElementById("set-transfer-name").value = u.transfer_owner_name || "";
      updateMemoPreview();

      const previewWrap = document.getElementById("static-qr-preview-wrap");
      const delQrBtn = document.getElementById("delete-static-qr-btn");
      if (u.has_static_qr && u.qr_slug) {
        previewWrap.classList.remove("hidden");
        delQrBtn.classList.remove("hidden");
        document.getElementById("static-qr-preview-img").src =
          `/qr/${encodeURIComponent(u.qr_slug)}/image?v=${state.photoVersion}`;
        document.getElementById("static-qr-link-text").textContent =
          u.static_qr_url || `${window.location.origin}/qr/${u.qr_slug}`;
      } else {
        previewWrap.classList.add("hidden");
        delQrBtn.classList.add("hidden");
      }
    }

    document.getElementById("ai-quota-text").textContent =
      state.aiUsage.limit > 0
        ? `${state.aiUsage.used} / ${state.aiUsage.limit} lượt`
        : `${state.aiUsage.used} lượt (Không giới hạn)`;

    // Member subscription card
    const subCard = document.getElementById("member-sub-card");
    if (u && u.role !== "admin") {
      subCard.classList.remove("hidden");
      const badgeEl = document.getElementById("member-sub-badge");
      const descEl = document.getElementById("member-sub-desc");
      const expStr = u.expires_at ? formatDateShort(u.expires_at) : "—";
      if (u.is_expired) {
        badgeEl.textContent = "⚠️ Đã hết hạn";
        badgeEl.style.color = "var(--neg)";
        descEl.textContent = `Gói sử dụng đã hết hạn vào ${expStr}. Bạn vẫn xem sổ cũ bình thường; chuyển khoản để duy trì tiếp.`;
      } else if (u.days_remaining !== null) {
        badgeEl.textContent =
          u.plan === "trial"
            ? `🎁 Dùng thử • Còn ${u.days_remaining} ngày`
            : `✅ Còn ${u.days_remaining} ngày`;
        badgeEl.style.color = "var(--pos)";
        descEl.textContent = `Hạn sử dụng đến hết ngày ${expStr}.`;
      } else {
        badgeEl.textContent = "✅ Đang hoạt động";
        descEl.textContent = "";
      }

      if (state.subscription) {
        const sub = state.subscription;
        document.getElementById("toggle-renewal-qr-btn").textContent =
          `💳 Hiện mã QR duy trì (${formatMoney(sub.feeVnd)} / ${sub.days} ngày)`;
        const grid = document.getElementById("renewal-bank-grid");
        grid.textContent = "";
        if (sub.adminBank) {
          const rows = [
            ["Ngân hàng", sub.adminBank.bankId],
            ["Số tài khoản", sub.adminBank.accountNo],
            ["Chủ tài khoản", sub.adminBank.accountName],
            ["Số tiền", formatMoney(sub.feeVnd)],
            ["Nội dung CK", sub.memo || ""],
          ];
          for (const [k, v] of rows) {
            const br = el("div", "bank-row");
            br.appendChild(el("span", "bank-key", k));
            br.appendChild(el("span", "bank-val", v));
            grid.appendChild(br);
          }
        }
      }
    } else {
      subCard.classList.add("hidden");
    }

    const adminCard = document.getElementById("admin-team-card");
    const teamList = document.getElementById("admin-team-list");
    if (u && u.role === "admin" && Array.isArray(state.teamUsers)) {
      adminCard.classList.remove("hidden");
      if (state.subscription) {
        document.getElementById("admin-sub-fee").value = String(
          state.subscription.feeVnd || 19000,
        );
        document.getElementById("admin-sub-days").value = String(
          state.subscription.days || 30,
        );
      }
      teamList.textContent = "";
      for (const m of state.teamUsers) {
        const row = el("div", "manage-person-row");
        const top = el("div", "row-between");
        const handle = m.username ? ` (@${m.username})` : "";
        top.appendChild(el("strong", "", `${m.display_name}${handle}`));
        let badge;
        if (m.role === "admin") {
          badge = "👑 Admin (Vĩnh viễn)";
        } else if (m.status === "pending") {
          badge = "⏳ Chờ duyệt";
        } else if (m.status === "blocked") {
          badge = "🔒 Đã khoá";
        } else if (m.is_expired) {
          badge = `⚠️ Hết hạn (${formatDateShort(m.expires_at)})`;
        } else if (m.days_remaining !== null && m.expires_at) {
          badge = `✅ Còn ${m.days_remaining}d (${formatDateShort(m.expires_at)})`;
        } else {
          badge = "✅ Hoạt động";
        }
        top.appendChild(el("span", "hint-text", badge));
        row.appendChild(top);

        const meta = el(
          "div",
          "hint-text",
          `ID: ${m.telegram_user_id} • AI tháng này: ${m.monthly_ai_used || 0} lượt`,
        );
        row.appendChild(meta);

        if (m.role !== "admin") {
          const actions = el("div", "manage-person-actions");
          if (m.status !== "active") {
            const okBtn = el("button", "entry-btn photo-has", "✅ Duyệt (+30d free)");
            okBtn.type = "button";
            okBtn.addEventListener("click", () => updateTeamMemberStatus(m.telegram_user_id, "active"));
            actions.appendChild(okBtn);
          } else {
            const extDays = (state.subscription && state.subscription.days) || 30;
            const extBtn = el("button", "entry-btn photo-has", `📅 +${extDays} ngày`);
            extBtn.type = "button";
            extBtn.addEventListener("click", () => extendTeamMember(m.telegram_user_id, extDays));
            actions.appendChild(extBtn);
          }
          if (m.status !== "blocked") {
            const blockBtn = el("button", "entry-btn danger", "🔒 Khoá");
            blockBtn.type = "button";
            blockBtn.addEventListener("click", () => updateTeamMemberStatus(m.telegram_user_id, "blocked"));
            actions.appendChild(blockBtn);
          }
          row.appendChild(actions);
        }
        teamList.appendChild(row);
      }
    } else {
      adminCard.classList.add("hidden");
    }
  }

  async function extendTeamMember(userId, days) {
    try {
      const res = await apiRequest(`/api/app/admin/users/${userId}/extend`, {
        method: "POST",
        json: { days },
      });
      haptic("success");
      state.teamUsers = res.teamUsers;
      renderSettingsTab();
      showToast(`Đã cộng +${days} ngày và báo cho thành viên!`);
    } catch (err) {
      haptic("error");
      showToast(err.message || "Gia hạn thất bại");
    }
  }

  document.getElementById("toggle-renewal-qr-btn").addEventListener("click", () => {
    const box = document.getElementById("renewal-qr-box");
    const isHidden = box.classList.toggle("hidden");
    if (!isHidden) {
      const img = document.getElementById("renewal-qr-img");
      const q = new URLSearchParams({ initData: getInitData(), v: String(Date.now()) });
      img.src = `/api/app/subscription/qr-proxy?${q.toString()}`;
    }
  });

  document.getElementById("copy-renewal-memo-btn").addEventListener("click", async () => {
    const memo = state.subscription && state.subscription.memo;
    if (!memo) return;
    try {
      await navigator.clipboard.writeText(memo);
      haptic("success");
      showToast("Đã copy nội dung chuyển khoản!");
    } catch {
      showToast(memo);
    }
  });

  document.getElementById("notify-renewal-paid-btn").addEventListener("click", async () => {
    const btn = document.getElementById("notify-renewal-paid-btn");
    btn.disabled = true;
    try {
      await apiRequest("/api/app/subscription/notify-paid", { method: "POST" });
      haptic("success");
      showToast("Đã báo quản trị viên! Tài khoản sẽ được cộng ngày ngay khi xác nhận.");
    } catch (err) {
      haptic("error");
      showToast(err.message || "Không gửi được thông báo");
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById("save-sub-config-btn").addEventListener("click", async () => {
    const feeVnd = Number(document.getElementById("admin-sub-fee").value);
    const days = Number(document.getElementById("admin-sub-days").value);
    if (!Number.isFinite(feeVnd) || feeVnd < 1000 || !Number.isFinite(days) || days < 1) {
      showToast("Vui lòng nhập số tiền (>= 1.000đ) và số ngày hợp lệ");
      return;
    }
    try {
      const res = await apiRequest("/api/app/admin/subscription-config", {
        method: "PATCH",
        json: { feeVnd: Math.round(feeVnd), days: Math.round(days) },
      });
      haptic("success");
      if (state.subscription) {
        state.subscription.feeVnd = res.config.feeVnd;
        state.subscription.days = res.config.days;
      }
      renderSettingsTab();
      showToast(`Đã lưu: ${formatMoney(res.config.feeVnd)} / ${res.config.days} ngày`);
    } catch (err) {
      haptic("error");
      showToast(err.message || "Lưu cấu hình thất bại");
    }
  });

  async function updateTeamMemberStatus(userId, status) {
    try {
      const res = await apiRequest(`/api/app/admin/users/${userId}/status`, {
        method: "POST",
        json: { status },
      });
      haptic("success");
      state.teamUsers = res.teamUsers;
      renderSettingsTab();
      showToast(status === "active" ? "Đã duyệt thành viên!" : "Đã khoá thành viên");
    } catch (err) {
      haptic("error");
      showToast(err.message || "Cập nhật thất bại");
    }
  }

  document.getElementById("set-transfer-name").addEventListener("input", updateMemoPreview);
  document.getElementById("set-bank-name").addEventListener("input", updateMemoPreview);

  document.getElementById("save-settings-btn").addEventListener("click", async () => {
    const btn = document.getElementById("save-settings-btn");
    btn.disabled = true;
    btn.textContent = "Đang lưu...";
    try {
      const res = await apiRequest("/api/app/settings", {
        method: "PATCH",
        json: {
          bank_id: document.getElementById("set-bank-id").value,
          bank_account_no: document.getElementById("set-bank-no").value.trim(),
          bank_account_name: document.getElementById("set-bank-name").value.trim(),
          transfer_owner_name: document.getElementById("set-transfer-name").value.trim(),
        },
      });
      haptic("success");
      state.user = res.user;
      state.bank = res.bank;
      state.settlePreview = null;
      renderSettingsTab();
      showToast("Đã lưu thông tin ngân hàng của bạn!");
    } catch (err) {
      haptic("error");
      showToast(err.message || "Lưu cài đặt thất bại");
    } finally {
      btn.disabled = false;
      btn.textContent = "💾 Lưu thông tin ngân hàng";
    }
  });

  const staticQrFileInput = document.getElementById("static-qr-file");
  document.getElementById("upload-static-qr-btn").addEventListener("click", () => {
    staticQrFileInput.value = "";
    staticQrFileInput.click();
  });
  staticQrFileInput.addEventListener("change", async () => {
    const file = staticQrFileInput.files && staticQrFileInput.files[0];
    if (!file) return;
    showToast("Đang tải ảnh QR tĩnh lên...");
    try {
      const compressed = await compressImageIfNeeded(file);
      const form = new FormData();
      form.append("photo", compressed, "qr-static.jpg");
      const res = await apiRequest("/api/app/settings/static-qr", {
        method: "POST",
        body: form,
      });
      haptic("success");
      state.user = res.user;
      state.photoVersion += 1;
      renderSettingsTab();
      showToast("Đã cập nhật ảnh QR tĩnh!");
    } catch (err) {
      haptic("error");
      showToast(err.message || "Tải ảnh QR thất bại");
    }
  });

  document.getElementById("delete-static-qr-btn").addEventListener("click", async () => {
    try {
      const res = await apiRequest("/api/app/settings/static-qr", { method: "DELETE" });
      haptic("light");
      state.user = res.user;
      renderSettingsTab();
      showToast("Đã gỡ ảnh QR tĩnh");
    } catch (err) {
      showToast(err.message || "Không gỡ được ảnh QR");
    }
  });

  document.getElementById("copy-static-qr-btn").addEventListener("click", async () => {
    const link = document.getElementById("static-qr-link-text").textContent;
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      haptic("success");
      showToast("Đã copy đường link QR tĩnh!");
    } catch {
      showToast(link);
    }
  });

  document.getElementById("refresh-team-btn").addEventListener("click", () => {
    haptic("light");
    refreshBootstrap();
  });

  // ==================== WIRE NAV & BOOT ====================
  document.querySelectorAll(".tab-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      haptic("light");
      switchTab(btn.dataset.tab);
    });
  });

  const cached = loadBootstrapCache();
  if (cached) {
    applyBootstrap(cached);
  }
  refreshBootstrap();
})();
