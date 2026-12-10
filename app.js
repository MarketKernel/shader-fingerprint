import {
  BIT_COUNT,
  BIT_SHADER_COUNT,
  allSlotBitShaderIds,
  bitShaderId,
  bitsFromOffset,
  detectFirstVisitTimestamp,
} from "./shader-cache.js";

const STORAGE_KEY = "shader-cache-lab:ts25:v1";
const HISTORY_LIMIT = 24;

const visitLabels = {
  first: "Первый запуск",
  return: "Повторный запуск",
  unknown: "Недоступен",
};

const outcomeLabels = {
  first: "Первый визит",
  return: "Опознан",
  reseeded: "Новый маркер",
  corrupted: "Лимит слотов",
  uncertain: "Не определён",
};

const numberFormat = new Intl.NumberFormat("ru", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const intFormat = new Intl.NumberFormat("ru");

const fullDateFormat = new Intl.DateTimeFormat("ru", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

const shortDateFormat = new Intl.DateTimeFormat("ru", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function element(id) {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Отсутствует элемент #${id}`);
  return found;
}

function formatTime(ms) {
  return `${numberFormat.format(ms)} мс`;
}

function formatHex25(offsetSec) {
  return `0x${(offsetSec >>> 0).toString(16).toUpperCase().padStart(7, "0")}`;
}

function formatDurationWeight(bitIndex) {
  const sec = 1 << bitIndex;
  if (sec >= 86_400) {
    const days = sec / 86_400;
    return days >= 10 ? `~${Math.round(days)} дн` : `~${days.toFixed(1)} дн`;
  }
  if (sec >= 3_600) {
    const hours = sec / 3_600;
    return hours >= 10 ? `~${Math.round(hours)} ч` : `~${hours.toFixed(1)} ч`;
  }
  if (sec >= 60) {
    const mins = sec / 60;
    return mins >= 10 ? `~${Math.round(mins)} мин` : `~${mins.toFixed(1)} мин`;
  }
  return `${sec} с`;
}

function formatAge(unixSec) {
  const diffSec = Math.max(0, Math.floor(Date.now() / 1000) - unixSec);
  if (diffSec < 3) return "только что";
  if (diffSec < 60) return `${diffSec} сек назад`;
  if (diffSec < 3_600) {
    const mins = Math.floor(diffSec / 60);
    const secs = diffSec % 60;
    return secs > 0 ? `${mins} мин ${secs} с назад` : `${mins} мин назад`;
  }
  if (diffSec < 86_400) {
    const hours = Math.floor(diffSec / 3_600);
    const mins = Math.floor((diffSec % 3_600) / 60);
    return mins > 0 ? `${hours} ч ${mins} мин назад` : `${hours} ч назад`;
  }
  const days = Math.floor(diffSec / 86_400);
  return `${days} дн назад`;
}

function isHistoryEntry(value) {
  if (!value || typeof value !== "object") return false;
  return (
    typeof value.at === "number" &&
    Number.isFinite(value.at) &&
    typeof value.visit === "string" &&
    Object.hasOwn(visitLabels, value.visit) &&
    typeof value.outcome === "string" &&
    Object.hasOwn(outcomeLabels, value.outcome) &&
    (value.unixSec === null || (typeof value.unixSec === "number" && Number.isInteger(value.unixSec))) &&
    typeof value.slotLabel === "string" &&
    (value.markerMs === null || (typeof value.markerMs === "number" && Number.isFinite(value.markerMs))) &&
    typeof value.coldMs === "number" &&
    Number.isFinite(value.coldMs) &&
    typeof value.warmMs === "number" &&
    Number.isFinite(value.warmMs) &&
    typeof value.elapsedMs === "number" &&
    Number.isFinite(value.elapsedMs)
  );
}

function readHistory() {
  let saved;
  try {
    saved = localStorage.getItem(STORAGE_KEY);
  } catch {
    return undefined;
  }
  if (!saved) return [];
  try {
    const parsed = JSON.parse(saved);
    return Array.isArray(parsed) ? parsed.filter(isHistoryEntry).slice(0, HISTORY_LIMIT) : [];
  } catch {
    return [];
  }
}

function saveHistory(entries) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(0, HISTORY_LIMIT)));
    return true;
  } catch {
    return false;
  }
}

function setEngine(available) {
  element("engine").dataset.available = String(available);
  element("engine-label").textContent = available ? "WebGL 2 активен" : "WebGL 2 недоступен";
}

function setControlsDisabled(disabled, allowFillSlot = false) {
  element("reload").disabled = disabled;
  element("fill-slot").disabled = disabled || !allowFillSlot;
}

function renderBitPills(bits) {
  const container = element("bit-pills");
  container.replaceChildren();

  // MSB (bit 24) -> LSB (bit 0) so binary reads left-to-right.
  for (let bitIndex = BIT_COUNT - 1; bitIndex >= 0; bitIndex--) {
    const value = bits[bitIndex] ?? null;
    const pill = document.createElement("span");
    pill.className = "bit-pill";
    // Visual grouping every 4 bits from LSB (1 + 4 + 4 + 4 + 4 + 4 + 4 = 25)
    if (bitIndex > 0 && bitIndex % 4 === 0) {
      pill.classList.add("group-gap");
    }
    const text = value === null ? "?" : String(value);
    pill.dataset.bit = text;
    pill.textContent = text;
    pill.title = `Бит ${bitIndex} (2^${bitIndex} = ${intFormat.format(1 << bitIndex)} с, ${formatDurationWeight(bitIndex)}): ${text}`;
    container.append(pill);
  }
}

function renderTimestampCard(unixSec, offsetSec, epochYear, metaText, bits) {
  if (unixSec === null || offsetSec === null) {
    element("first-visit-date").textContent = "—";
    element("first-visit-age").textContent = "";
    element("first-visit-unix").textContent = "Unix: —";
    element("ts-meta").textContent = metaText;
    renderBitPills(bits ?? Array.from({ length: BIT_COUNT }, () => null));
    return;
  }

  element("first-visit-date").textContent = fullDateFormat.format(unixSec * 1000);
  element("first-visit-age").textContent = formatAge(unixSec);
  element("first-visit-unix").textContent =
    `Unix ${unixSec} · +${intFormat.format(offsetSec)} с от 1 янв ${epochYear} UTC · ${formatHex25(offsetSec)}`;
  element("ts-meta").textContent = metaText;
  renderBitPills(bits ?? bitsFromOffset(offsetSec));
}

function renderCalibrationTimings(calibration, marker0, parallelSupported) {
  const markerMs = marker0?.probe.totalMs ?? 0;
  const maxMs = Math.max(markerMs, calibration.cold.totalMs, calibration.warm.totalMs, 0.01);

  element("marker-time").textContent = marker0 ? formatTime(marker0.probe.totalMs) : "—";
  element("marker-bar").style.width = marker0 ? `${(100 * marker0.probe.totalMs) / maxMs}%` : "0%";

  element("cold-time").textContent = formatTime(calibration.cold.totalMs);
  element("cold-bar").style.width = `${(100 * calibration.cold.totalMs) / maxMs}%`;

  element("warm-time").textContent = formatTime(calibration.warm.totalMs);
  element("warm-bar").style.width = `${(100 * calibration.warm.totalMs) / maxMs}%`;

  element("prime-build").textContent = formatTime(calibration.prime.buildMs);
  element("cold-build").textContent = formatTime(calibration.cold.buildMs);
  element("warm-build").textContent = formatTime(calibration.warm.buildMs);
  element("parallel-support").textContent = parallelSupported
    ? "KHR_parallel_shader_compile"
    : "батчинг без KHR";
}

function renderMarkerProbes(probes) {
  const container = element("probes-log");
  const list = element("probes-list");
  list.replaceChildren();
  if (probes.length === 0) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  const stateLabels = { warm: "кэш", cold: "холодный", uncertain: "сомнит." };
  for (const entry of probes) {
    const item = document.createElement("li");
    item.dataset.state = entry.probe.state;
    item.textContent =
      `маркер #${entry.generation} (id ${entry.probe.id}): ${formatTime(entry.probe.totalMs)} (${stateLabels[entry.probe.state]})`;
    list.append(item);
  }
}

function createShaderCell(shaderId, timeText, tagText, role, barPercent) {
  const cell = document.createElement("td");
  cell.className = "shader-cell";

  const row = document.createElement("div");
  row.className = "shader-cell-row";

  const leftSpan = document.createElement("span");
  const idSpan = document.createElement("span");
  idSpan.className = "shader-id-label";
  idSpan.textContent = `#${shaderId}`;
  leftSpan.append(idSpan, document.createTextNode(timeText));

  const tagSpan = document.createElement("span");
  tagSpan.className = "shader-tag";
  tagSpan.dataset.role = role;
  tagSpan.textContent = tagText;

  row.append(leftSpan, tagSpan);
  cell.append(row);

  if (role !== "skipped" && role !== "early-exit") {
    const bar = document.createElement("div");
    bar.className = "mini-bar";
    const fill = document.createElement("span");
    fill.dataset.role = role;
    fill.style.width = `${Math.max(4, Math.min(100, barPercent))}%`;
    bar.append(fill);
    cell.append(bar);
  }

  return cell;
}

function createBitLabelCell(bitIndex) {
  const cell = document.createElement("td");
  const indexSpan = document.createElement("span");
  indexSpan.className = "bit-index";
  indexSpan.textContent = `Бит ${bitIndex}`;
  const weightSpan = document.createElement("span");
  weightSpan.className = "bit-weight";
  weightSpan.textContent = `2^${bitIndex} · ${formatDurationWeight(bitIndex)}`;
  cell.append(indexSpan, weightSpan);
  return cell;
}

function createResultCell(bit, statusNote) {
  const valueCell = document.createElement("td");
  const badge = document.createElement("span");
  badge.className = "bit-result-badge";
  const pill = document.createElement("span");
  pill.className = "bit-pill";
  const bitText = bit === null ? "?" : String(bit);
  pill.dataset.bit = bitText;
  pill.textContent = bitText;
  const note = document.createElement("span");
  note.className = "bit-result-note";
  note.textContent = statusNote;
  badge.append(note, pill);
  valueCell.append(badge);
  return valueCell;
}

function renderWriteMatrix(generation, unixSec, writes, writeSummary) {
  element("bits-subtitle").textContent =
    `Первый визит (${fullDateFormat.format(unixSec * 1000)}). В слот #${generation} скомпилировано ровно ${BIT_COUNT} из ${BIT_SHADER_COUNT} шейдеров батчами по ${writeSummary.batchSize} за ${formatTime(writeSummary.totalMs)}; вторые половинки пар остались холодными.`;
  element("bits-mode-badge").textContent = `Слот #${generation} · записано ${BIT_COUNT}/${BIT_SHADER_COUNT}`;

  const tbody = element("bits-rows");
  tbody.replaceChildren();

  const maxMs = Math.max(...writes.map((w) => w.avgMs), 0.01);
  const byIndex = new Map(writes.map((w) => [w.bitIndex, w]));

  for (let bitIndex = BIT_COUNT - 1; bitIndex >= 0; bitIndex--) {
    const write = byIndex.get(bitIndex);
    if (!write) continue;
    const row = document.createElement("tr");
    const pct = (100 * write.avgMs) / maxMs;
    const id0 = bitShaderId(generation, bitIndex, 0);
    const id1 = bitShaderId(generation, bitIndex, 1);

    const zeroCell =
      write.bit === 0
        ? createShaderCell(id0, `~${formatTime(write.avgMs)}`, "записан", "written", pct)
        : createShaderCell(id0, "—", "не запускался", "skipped", 0);
    const oneCell =
      write.bit === 1
        ? createShaderCell(id1, `~${formatTime(write.avgMs)}`, "записан", "written", pct)
        : createShaderCell(id1, "—", "не запускался", "skipped", 0);

    row.append(createBitLabelCell(bitIndex), zeroCell, oneCell, createResultCell(write.bit, "батч"));
    tbody.append(row);
  }

  element("migration-footer").hidden = true;
}

function renderReadMatrix(readGeneration, reads, skippedCount, probedShaderCount, footerMessage) {
  const decodedCount = reads.filter((r) => r.bit !== null).length;
  const earlyExitNote =
    skippedCount > 0 ? ` · early-exit пропустил ${skippedCount}` : "";
  element("bits-subtitle").textContent =
    `В слоте #${readGeneration} проверено ${probedShaderCount} из ${BIT_SHADER_COUNT} битовых шейдеров${earlyExitNote}.`;
  element("bits-mode-badge").textContent =
    `Слот #${readGeneration} · ${decodedCount}/${BIT_COUNT} бит · ${probedShaderCount}/${BIT_SHADER_COUNT} ш.`;

  const tbody = element("bits-rows");
  tbody.replaceChildren();

  if (reads.length === 0) {
    renderEmptyBitsMatrix("Чтение битовых шейдеров не выполнялось.");
    return;
  }

  const maxMs = Math.max(
    ...reads.flatMap((r) => [r.zero.totalMs, r.one ? r.one.totalMs : 0]),
    0.01,
  );
  const byIndex = new Map(reads.map((r) => [r.bitIndex, r]));

  for (let bitIndex = BIT_COUNT - 1; bitIndex >= 0; bitIndex--) {
    const read = byIndex.get(bitIndex);
    if (!read) continue;
    const row = document.createElement("tr");
    const id0 = read.zero.id;
    const id1 = bitShaderId(readGeneration, bitIndex, 1);

    const zeroPct = (100 * read.zero.totalMs) / maxMs;
    const onePct = read.one ? (100 * read.one.totalMs) / maxMs : 0;

    let zeroCell;
    let oneCell;
    let statusNote = "";

    if (read.status === "early-exit") {
      zeroCell = createShaderCell(id0, formatTime(read.zero.totalMs), "кэш", "cached", zeroPct);
      oneCell = createShaderCell(id1, "пропущен", "early-exit", "early-exit", 0);
      statusNote = "early-exit";
    } else if (read.status === "decoded" || read.status === "weak") {
      const fastRole = read.status === "decoded" ? "cached" : "warn";
      const fastTag = read.status === "decoded" ? "кэш" : "быстрее";
      zeroCell = createShaderCell(
        id0,
        formatTime(read.zero.totalMs),
        read.bit === 0 ? fastTag : "компиляция",
        read.bit === 0 ? fastRole : "cold",
        zeroPct,
      );
      oneCell = createShaderCell(
        id1,
        formatTime(read.one.totalMs),
        read.bit === 1 ? fastTag : "компиляция",
        read.bit === 1 ? fastRole : "cold",
        onePct,
      );
      statusNote = `Δ ${formatTime(read.diffMs)}`;
    } else if (read.status === "both-warm") {
      zeroCell = createShaderCell(id0, formatTime(read.zero.totalMs), "кэш", "warn", zeroPct);
      oneCell = createShaderCell(id1, formatTime(read.one.totalMs), "кэш", "warn", onePct);
      statusNote = "оба в кэше";
    } else if (read.status === "both-cold") {
      zeroCell = createShaderCell(id0, formatTime(read.zero.totalMs), "холодный", "warn", zeroPct);
      oneCell = createShaderCell(id1, formatTime(read.one.totalMs), "холодный", "warn", onePct);
      statusNote = "оба холодные";
    } else {
      zeroCell = createShaderCell(id0, formatTime(read.zero.totalMs), "неясно", "warn", zeroPct);
      oneCell = createShaderCell(id1, formatTime(read.one.totalMs), "неясно", "warn", onePct);
      statusNote = "шум";
    }

    row.append(createBitLabelCell(bitIndex), zeroCell, oneCell, createResultCell(read.bit, statusNote));
    tbody.append(row);
  }

  const migrationFooter = element("migration-footer");
  if (footerMessage) {
    element("migration-note").textContent = footerMessage;
    migrationFooter.hidden = false;
  } else {
    migrationFooter.hidden = true;
  }
}

function renderEmptyBitsMatrix(message) {
  element("bits-mode-badge").textContent = "Не выполнялось";
  const tbody = element("bits-rows");
  tbody.replaceChildren();
  const row = document.createElement("tr");
  const cell = document.createElement("td");
  cell.colSpan = 4;
  cell.className = "empty-cell";
  cell.textContent = message;
  row.append(cell);
  tbody.append(row);
  element("migration-footer").hidden = true;
}

function renderHistory(history) {
  const rows = element("history-rows");
  rows.replaceChildren();
  element("empty-history").hidden = history.length > 0;
  element("history-table").hidden = history.length === 0;

  for (const run of history) {
    const row = document.createElement("tr");
    const tsLabel = run.unixSec === null ? "—" : shortDateFormat.format(run.unixSec * 1000);
    const cells = [
      shortDateFormat.format(run.at),
      visitLabels[run.visit],
      outcomeLabels[run.outcome],
      tsLabel,
      run.slotLabel,
      run.markerMs === null ? "—" : formatTime(run.markerMs),
      formatTime(run.coldMs),
      formatTime(run.warmMs),
      formatTime(run.elapsedMs),
    ];
    for (const value of cells) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    rows.append(row);
  }
}

let activeCache = null;
let activeSlot = null;

async function handleFillActiveSlot() {
  if (!activeCache || activeSlot === null) return;
  const targetSlot = activeSlot;
  setControlsDisabled(true, false);

  const previewStatus = element("preview-status");
  previewStatus.hidden = false;
  previewStatus.textContent = `Заполнение всех ${BIT_SHADER_COUNT} шейдеров слота #${targetSlot}…`;

  try {
    const ids = allSlotBitShaderIds(targetSlot);
    const summary = await activeCache.writeShaders(ids, ({ completed, total }) => {
      previewStatus.textContent = `Заполнение слота #${targetSlot}: ${completed}/${total} шейдеров…`;
    });

    element("verdict").textContent = `Слот #${targetSlot} заполнен (${BIT_SHADER_COUNT}/${BIT_SHADER_COUNT})`;
    element("verdict").dataset.tone = "warn";
    element("verdict-detail").textContent =
      `Все ${BIT_SHADER_COUNT} битовых шейдеров слота #${targetSlot} скомпилированы в кэш за ${formatTime(summary.totalMs)} ` +
      `(следующий маркер #${targetSlot + 1} не тронут). Нажмите «Перезагрузить тест», чтобы увидеть авто-переход на новый маркер и запись нового timestamp.`;
    element("slot-badge").textContent = `Слот #${targetSlot} (50/50 тест)`;
    previewStatus.hidden = true;
    activeSlot = null;
  } catch (error) {
    console.error(error);
    element("verdict").textContent = "Ошибка заполнения слота";
    element("verdict").dataset.tone = "error";
    element("verdict-detail").textContent = error instanceof Error ? error.message : "Не удалось скомпилировать шейдеры слота.";
    previewStatus.textContent = "Ошибка заполнения";
  } finally {
    setControlsDisabled(false, activeSlot !== null);
  }
}

async function runDetection() {
  setControlsDisabled(true, false);
  activeCache = null;
  activeSlot = null;

  const history = readHistory();
  renderHistory(history ?? []);
  renderTimestampCard(null, null, new Date().getUTCFullYear(), `${BIT_COUNT} бит · ${BIT_SHADER_COUNT} шейдеров`);

  const canvas = element("shader");
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false });
  setEngine(gl !== null);

  if (!gl) {
    element("verdict").textContent = "Детекция недоступна";
    element("verdict").dataset.tone = "error";
    element("verdict-detail").textContent = "Браузер не создал контекст WebGL 2.";
    element("preview-status").textContent = "Для работы нужен WebGL 2";
    renderEmptyBitsMatrix("WebGL 2 недоступен в этом браузере.");
    setControlsDisabled(false, false);
    return;
  }

  const verdict = element("verdict");
  const detail = element("verdict-detail");
  const previewStatus = element("preview-status");

  let report;
  try {
    report = await detectFirstVisitTimestamp(gl, {
      onProgress: (event) => {
        previewStatus.textContent = event.label;
      },
    });
  } catch (error) {
    console.error(error);
    verdict.textContent = "Замер прервался";
    verdict.dataset.tone = "error";
    detail.textContent = gl.isContextLost()
      ? "Контекст WebGL был потерян. Откройте страницу ещё раз."
      : error instanceof Error
        ? error.message
        : "Не удалось выполнить проверку шейдеров.";
    previewStatus.textContent = "Замер не завершён";
    renderEmptyBitsMatrix("Замер прервался из-за ошибки.");
    setControlsDisabled(false, false);
    return;
  }

  activeCache = report.cache;
  element("epoch-summary").textContent =
    `Эпоха: 1 янв ${report.epoch.year} UTC · ${BIT_COUNT} бит · ${BIT_SHADER_COUNT} шейдеров`;
  element("run-duration").textContent = `GLSL ES 3.00 · ${formatTime(report.elapsedMs)}`;

  const marker0 = report.markerProbes[0];
  renderCalibrationTimings(report.calibration, marker0, report.cache.parallelSupported);
  renderMarkerProbes(report.markerProbes);

  const localVisit = history ? (history.length > 0 ? "return" : "first") : "unknown";
  const previousStoredUnix = history?.find((entry) => entry.unixSec !== null)?.unixSec ?? null;

  let historyUnixSec = null;
  let slotLabel = "—";

  if (report.kind === "first") {
    historyUnixSec = report.unixSec;
    slotLabel = "#0";
    activeSlot = report.generation;
    verdict.textContent = "Первый визит · метка записана";
    verdict.dataset.tone = "first";
    detail.textContent =
      `Маркер присутствия #0 компилировался с нуля (${formatTime(marker0?.probe.totalMs ?? 0)}). ` +
      `В кэш GPU записан 25-битный timestamp текущего визита (${BIT_COUNT} шейдеров за ${formatTime(report.writeSummary.totalMs)}).`;
    renderTimestampCard(report.unixSec, report.offsetSec, report.epoch.year, "слот #0 · записан");
    element("slot-badge").textContent = "Слот #0 (активен)";
    renderWriteMatrix(report.generation, report.unixSec, report.writes, report.writeSummary);
  } else if (report.kind === "return") {
    historyUnixSec = report.unixSec;
    slotLabel = `#${report.readGeneration} → #${report.writtenGeneration}`;
    activeSlot = report.writtenGeneration;
    verdict.textContent = "Повторный визит · опознан";
    verdict.dataset.tone = report.confidence === "high" ? "return" : "warn";
    detail.textContent =
      report.confidence === "high"
        ? `Маркер сработал из кэша. Из слота #${report.readGeneration} восстановлено время самого первого входа и перенесено в слот #${report.writtenGeneration}.`
        : `Время первого входа восстановлено из слота #${report.readGeneration} и перенесено в слот #${report.writtenGeneration}, но часть бит имела слабый запас по времени.`;
    renderTimestampCard(
      report.unixSec,
      report.offsetSec,
      report.epoch.year,
      `слот #${report.readGeneration} → #${report.writtenGeneration}`,
    );
    element("slot-badge").textContent = `Слот #${report.writtenGeneration} (активен)`;
    const migrationNote =
      `Copy-on-read: исходный timestamp (${fullDateFormat.format(report.unixSec * 1000)}) перенесён в слот #${report.writtenGeneration} ` +
      `— ${BIT_COUNT} шейдеров записаны батчами по ${report.migrationSummary.batchSize} за ${formatTime(report.migrationSummary.totalMs)}. ` +
      `Следующий визит прочитает слот #${report.writtenGeneration}.`;
    renderReadMatrix(
      report.readGeneration,
      report.reads,
      report.skippedCount,
      report.probedShaderCount,
      migrationNote,
    );
  } else if (report.kind === "reseeded") {
    historyUnixSec = report.unixSec;
    slotLabel = `#${report.readGeneration} ↻ #${report.writtenGeneration}`;
    activeSlot = report.writtenGeneration;
    verdict.textContent = `Установлен новый маркер #${report.writtenGeneration}`;
    verdict.dataset.tone = "warn";
    const reasonText = {
      "polluted-slot": `Все ${BIT_SHADER_COUNT} битовых шейдеров слота #${report.readGeneration} уже были в кэше — невозможно определить исходное время входа.`,
      "empty-slot": `Маркер слота #${report.readGeneration} в кэше, но все ${BIT_SHADER_COUNT} битовых шейдеров оказались холодными (предыдущая запись прервалась).`,
      "partial-decode": `Маркер сработал, но не все ${BIT_COUNT} бит слота #${report.readGeneration} удалось уверенно декодировать.`,
      "out-of-range": `Считанный из слота #${report.readGeneration} timestamp вышел за допустимый диапазон текущего года.`,
    }[report.reason];
    detail.textContent =
      `${reasonText} Установлен маркер присутствия #${report.writtenGeneration} и записан новый 25-битный timestamp.`;
    renderTimestampCard(
      report.unixSec,
      report.offsetSec,
      report.epoch.year,
      `новый слот #${report.writtenGeneration}`,
    );
    element("slot-badge").textContent = `Слот #${report.writtenGeneration} (перезаписан)`;
    const reseedNote =
      `Переход на маркер #${report.writtenGeneration}: старый слот #${report.readGeneration} непригоден (${report.reason}), ` +
      `поэтому записан свежий timestamp (${fullDateFormat.format(report.unixSec * 1000)}) — ${BIT_COUNT} шейдеров за ${formatTime(report.reseedSummary.totalMs)}.`;
    renderReadMatrix(
      report.readGeneration,
      report.reads,
      report.skippedCount,
      report.probedShaderCount,
      reseedNote,
    );
  } else if (report.kind === "corrupted") {
    slotLabel = `#${report.readGeneration}`;
    verdict.textContent = "Достигнут лимит слотов";
    verdict.dataset.tone = "warn";
    detail.textContent = "Исчерпан максимальный лимит поколений маркеров в текущем профиле браузера.";
    renderTimestampCard(null, null, report.epoch.year, "лимит слотов");
    element("slot-badge").textContent = `Слот #${report.readGeneration}`;
    renderEmptyBitsMatrix("Достигнут лимит слотов поколений.");
  } else {
    verdict.textContent = "Сигнал кэша неразличим";
    verdict.dataset.tone = "warn";
    detail.textContent =
      report.reason === "no-signal"
        ? "Холодная и повторная компиляции заняли почти одинаковое время — кэш шейдеров отключён или недоступен."
        : "Время маркерного шейдера #0 попало в промежуточную зону между холодным и тёплым контролем. Перезагрузите тест.";
    renderTimestampCard(null, null, report.epoch.year, "кэш не подтверждён");
    element("slot-badge").textContent = "Слот —";
    renderEmptyBitsMatrix("Битовые шейдеры не запускались из-за неразличимого сигнала калибровки или маркера.");
  }

  const visitElement = element("visit");
  visitElement.dataset.visit = localVisit;
  if (localVisit === "first" && (report.kind === "return" || report.kind === "reseeded")) {
    visitElement.textContent = "Пусто (но GPU кэш опознал!)";
  } else if (localVisit === "return" && previousStoredUnix !== null) {
    visitElement.textContent = `Повторный · был ${shortDateFormat.format(previousStoredUnix * 1000)}`;
  } else {
    visitElement.textContent = visitLabels[localVisit];
  }

  const entry = {
    at: Date.now(),
    visit: localVisit,
    outcome: report.kind,
    unixSec: historyUnixSec,
    slotLabel,
    markerMs: marker0 ? marker0.probe.totalMs : null,
    coldMs: report.calibration.cold.totalMs,
    warmMs: report.calibration.warm.totalMs,
    elapsedMs: report.elapsedMs,
  };
  const nextHistory = [entry, ...(history ?? [])].slice(0, HISTORY_LIMIT);
  if (!saveHistory(nextHistory)) {
    element("history-note").textContent = "Браузер не смог сохранить историю в localStorage.";
  }
  renderHistory(nextHistory);

  try {
    report.cache.drawPreview();
    canvas.classList.add("ready");
    previewStatus.hidden = true;
  } catch (error) {
    console.error(error);
    previewStatus.textContent = "Предпросмотр недоступен";
  }

  setControlsDisabled(false, activeSlot !== null);
}

element("reload").addEventListener("click", () => location.reload());

element("fill-slot").addEventListener("click", () => {
  void handleFillActiveSlot();
});

element("clear-storage").addEventListener("click", () => {
  try {
    localStorage.removeItem(STORAGE_KEY);
    renderHistory([]);
    element("history-note").textContent =
      "localStorage очищен — перезагрузите тест, чтобы проверить восстановление времени первого визита только по кэшу GPU.";
  } catch {
    element("history-note").textContent = "Не удалось очистить localStorage.";
  }
});

window.setTimeout(() => {
  void runDetection();
}, 0);
