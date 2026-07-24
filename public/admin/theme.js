/* 突出色（accent）主题。两个页面共用：先同步应用已保存的颜色避免闪烁，
   DOM 就绪后在顶栏注入取色器。存储在 localStorage，纯前端，不经过 Worker。 */
(() => {
  const STORAGE_KEY = "gateway-accent";
  const DEFAULT_RGB = [122, 205, 173];

  const PRESETS = [
    { name: "薄荷", rgb: [122, 205, 173] },
    { name: "天青", rgb: [116, 176, 224] },
    { name: "靛蓝", rgb: [138, 156, 232] },
    { name: "紫罗兰", rgb: [176, 148, 226] },
    { name: "玫瑰", rgb: [230, 138, 160] },
    { name: "琥珀", rgb: [226, 176, 106] },
    { name: "苔绿", rgb: [166, 196, 122] },
    { name: "石墨", rgb: [168, 176, 184] },
  ];

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  /* 深色底上的可读范围：太暗则文字色（--mint）看不清，太艳则大面积按钮刺眼。
     任何选中的颜色都会先被规整到这个区间，所以取色器不会选出破坏 UI 的颜色。 */
  const SAFE_SATURATION = [.22, .82];
  const SAFE_LIGHTNESS = [.55, .78];
  /* accent 同时被当作面板上的文字色（.eyebrow / .button.secondary / code 等），
     所以还要保证相对亮度够高：这个下限对应 --surface 上约 4.5:1。
     HSL 亮度不等于感知亮度（纯蓝 L=.55 依然很暗），必须按亮度再抬一次。 */
  const TEXT_LUMINANCE_FLOOR = .245;

  function rgbToHsl([r, g, b]) {
    const [rn, gn, bn] = [r / 255, g / 255, b / 255];
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const l = (max + min) / 2;
    const d = max - min;
    if (!d) return [0, 0, l];
    const s = l > .5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
    else if (max === gn) h = ((bn - rn) / d + 2) / 6;
    else h = ((rn - gn) / d + 4) / 6;
    return [h, s, l];
  }

  function hslToRgb([h, s, l]) {
    if (!s) { const v = Math.round(l * 255); return [v, v, v]; }
    const q = l < .5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const channel = (t) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    return [channel(h + 1 / 3), channel(h), channel(h - 1 / 3)].map((v) => Math.round(v * 255));
  }

  /* 规整到深色 UI 上可用的范围；灰度色（s≈0）保持中性，只调亮度。 */
  function normalize(rgb) {
    const [h, s, l] = rgbToHsl(rgb);
    const safeS = s < .04 ? 0 : clamp(s, SAFE_SATURATION[0], SAFE_SATURATION[1]);
    let lightness = clamp(l, SAFE_LIGHTNESS[0], SAFE_LIGHTNESS[1]);
    let out = hslToRgb([h, safeS, lightness]);
    while (relativeLuminance(out) < TEXT_LUMINANCE_FLOOR && lightness < .94) {
      lightness = Math.min(.94, lightness + .01);
      out = hslToRgb([h, safeS, lightness]);
    }
    return out;
  }

  const relativeLuminance = ([r, g, b]) => {
    const lin = [r, g, b].map((c) => {
      const n = c / 255;
      return n <= .03928 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4;
    });
    return .2126 * lin[0] + .7152 * lin[1] + .0722 * lin[2];
  };

  const toHex = ([r, g, b]) => `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`;

  const contrast = (a, b) => {
    const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
    return (hi + .05) / (lo + .05);
  };

  /* 压在 accent 之上的文字/图标色：同色系深墨 vs 近白，取对比度更高的一个。 */
  function inkOn(rgb) {
    const ink = rgb.map((c) => Math.round(c * .14));
    return contrast(rgb, ink) >= contrast(rgb, [255, 255, 255]) ? toHex(ink) : "#ffffff";
  }

  const fromHex = (hex) => {
    const m = /^#?([\da-f]{6})$/i.exec(hex.trim());
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };

  function read() {
    try {
      const parsed = (localStorage.getItem(STORAGE_KEY) || "").split(",").map((n) => parseInt(n, 10));
      if (parsed.length === 3 && parsed.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return parsed;
    } catch { /* 隐私模式下 localStorage 不可用，回落到默认色 */ }
    return null;
  }

  function apply(rgb) {
    const root = document.documentElement;
    root.style.setProperty("--accent-rgb", rgb.join(", "));
    root.style.setProperty("--on-accent", inkOn(rgb));
  }

  let current = read() || DEFAULT_RGB;
  apply(current);

  function persist(rgb, { isDefault = false } = {}) {
    current = rgb;
    apply(rgb);
    try {
      if (isDefault) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, rgb.join(", "));
    } catch { /* 写入失败时颜色仍然生效，只是不跨会话保留 */ }
  }

  function mount() {
    const host = document.querySelector(".topbar-actions");
    if (!host) return;

    const wrap = document.createElement("div");
    wrap.className = "accent-picker";
    wrap.innerHTML = `
      <button class="accent-trigger" type="button" aria-haspopup="dialog" aria-expanded="false" aria-label="自定义突出色" title="自定义突出色"><i></i></button>
      <div class="accent-pop" role="dialog" aria-label="突出色" hidden>
        <p class="accent-pop-title">突出色</p>
        <div class="accent-swatches"></div>
        <label class="accent-custom">
          <span>自定义</span>
          <input type="color" aria-label="自定义突出色">
        </label>
        <button class="accent-reset" type="button">恢复默认</button>
      </div>`;
    host.prepend(wrap);

    const trigger = wrap.querySelector(".accent-trigger");
    const pop = wrap.querySelector(".accent-pop");
    const swatches = wrap.querySelector(".accent-swatches");
    const custom = wrap.querySelector("input[type=color]");

    PRESETS.forEach((preset) => {
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = "accent-swatch";
      dot.dataset.rgb = preset.rgb.join(", ");
      dot.style.setProperty("--swatch", `rgb(${preset.rgb.join(", ")})`);
      dot.title = preset.name;
      dot.setAttribute("aria-label", preset.name);
      dot.addEventListener("click", () => {
        persist(preset.rgb, { isDefault: preset.rgb.join() === DEFAULT_RGB.join() });
        sync();
      });
      swatches.append(dot);
    });

    function sync() {
      const key = current.join(", ");
      swatches.querySelectorAll(".accent-swatch").forEach((dot) => {
        dot.setAttribute("aria-pressed", String(dot.dataset.rgb === key));
      });
      custom.value = toHex(current);
    }

    function close() {
      pop.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
    }

    trigger.addEventListener("click", () => {
      const opening = pop.hidden;
      pop.hidden = !opening;
      trigger.setAttribute("aria-expanded", String(opening));
      if (opening) sync();
    });

    /* 拖动取色时实时预览，规整后的结果可能与原始色不同，松手后写回输入框。 */
    custom.addEventListener("input", () => {
      const picked = fromHex(custom.value);
      if (picked) apply(normalize(picked));
    });
    custom.addEventListener("change", () => {
      const picked = fromHex(custom.value);
      if (!picked) return;
      persist(normalize(picked));
      sync();
    });

    wrap.querySelector(".accent-reset").addEventListener("click", () => {
      persist(DEFAULT_RGB, { isDefault: true });
      sync();
    });

    document.addEventListener("click", (event) => {
      if (!pop.hidden && !wrap.contains(event.target)) close();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !pop.hidden) { close(); trigger.focus(); }
    });

    sync();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();
