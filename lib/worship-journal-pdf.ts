// Server-only PDF text layout for worship bulletins.
// The old pdf-parse output emits each font run separately (Korean first, then the
// digits/brackets in another font), so "11/15(주일) 오후 5시" came out as
// "주일" / ": 11/15( )" / "5". Here every text item keeps its position, and lines are
// rebuilt by position along the text direction, which also works for the rotated
// (landscape) pages the bulletin uses.
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { WorshipService } from "@/lib/worship-journal";

export type PdfTextItem = { text: string; along: number; down: number; width: number; size: number; page: number };

type RawItem = { str?: string; transform: number[]; width?: number; hasEOL?: boolean };
type PdfjsModule = {
  getDocument: (options: Record<string, unknown>) => { promise: Promise<{
    numPages: number;
    getPage: (page: number) => Promise<{ getTextContent: () => Promise<{ items: RawItem[] }> }>;
  }>; destroy: () => Promise<void> };
};

async function loadPdfjs(): Promise<PdfjsModule> {
  // Load from node_modules at runtime: bundling pdfjs breaks its fake-worker import in Node.
  const entry = pathToFileURL(path.join(process.cwd(), "node_modules", "pdfjs-dist", "legacy", "build", "pdf.mjs")).href;
  // A real dynamic import (not rewritten to require by the bundler or the test transpiler).
  const dynamicImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<PdfjsModule>;
  return dynamicImport(entry);
}

const clean = (text: string) => text.replace(/�/g, "");

/** Join items of one visual line. An item may contain a space that is really the gap a
 * different font run fills (e.g. "화 는" with ")" drawn in between); split it there. */
export function joinLineItems(items: Array<Pick<PdfTextItem, "text" | "along" | "width">>, size: number) {
  const parts = items.filter((item) => item.text.trim()).map((item) => ({ ...item })).sort((a, b) => a.along - b.along);
  for (let guard = 0; guard < 500; guard += 1) {
    let changed = false;
    for (const host of parts) {
      const end = host.along + host.width;
      const guest = parts.find((other) => other !== host && other.along > host.along + size * 0.3 && other.along < end - size * 0.3);
      if (!guest) continue;
      const spaces = [...host.text.matchAll(/ +/g)];
      if (!spaces.length) continue;
      const at = (index: number) => host.along + host.width * (index / host.text.length);
      const best = spaces.reduce((pick, match) => Math.abs(at(match.index!) - guest.along) < Math.abs(at(pick.index!) - guest.along) ? match : pick);
      const cut = at(best.index!);
      const rightStart = Math.max(guest.along + guest.width, cut);
      const pieces = [
        { text: host.text.slice(0, best.index), along: host.along, width: Math.max(0, Math.min(cut, guest.along) - host.along) },
        { text: host.text.slice(best.index! + best[0].length), along: rightStart, width: Math.max(0, end - rightStart) }
      ].filter((piece) => piece.text.trim());
      parts.splice(parts.indexOf(host), 1, ...pieces);
      parts.sort((a, b) => a.along - b.along);
      changed = true;
      break;
    }
    if (!changed) break;
  }
  let text = "";
  parts.forEach((part, index) => {
    const previous = parts[index - 1];
    if (previous && part.along - (previous.along + previous.width) > size * 0.25) text += " ";
    text += part.text;
  });
  return text.replace(/\s+/g, " ").trim();
}

export async function pdfTextLayout(buffer: Buffer) {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, useSystemFonts: false });
  const doc = await task.promise;
  const lines: string[] = [];
  const items: PdfTextItem[] = [];
  try {
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      const content = await (await doc.getPage(pageNumber)).getTextContent();
      let group: RawItem[] = [];
      const flush = () => {
        const raw = group.filter((item) => typeof item.str === "string" && item.str.trim());
        group = [];
        if (!raw.length) return;
        const [a, b] = raw[0].transform;
        const size = Math.hypot(a, b) || 1;
        const ux = a / size;
        const uy = b / size;
        const placed = raw.map((item) => ({
          text: clean(item.str!),
          along: item.transform[4] * ux + item.transform[5] * uy,
          down: item.transform[4] * uy - item.transform[5] * ux,
          width: item.width ?? 0,
          size,
          page: pageNumber
        })).filter((item) => item.text.trim());
        items.push(...placed);
        // One stream "line" can still hold several visual lines; split by position.
        const visual: Array<{ down: number; members: typeof placed }> = [];
        for (const item of [...placed].sort((x, y) => x.down - y.down)) {
          const line = visual.find((candidate) => Math.abs(candidate.down - item.down) < size * 0.6);
          if (line) line.members.push(item); else visual.push({ down: item.down, members: [item] });
        }
        for (const line of visual) {
          const text = joinLineItems(line.members, size);
          if (text) lines.push(text);
        }
      };
      for (const item of content.items) {
        group.push(item);
        if (item.hasEOL) flush();
      }
      flush();
    }
  } finally {
    await task.destroy().catch(() => undefined);
  }
  return { lines, items };
}

const compact = (text: string) => text.replace(/\s+/g, "");

/** Read the 예배 섬김 table by position: header labels give the 6 columns, each date in
 * the date column gives a row band. Returns null when the table can't be located safely. */
export function extractServiceFromPdfItems(
  items: PdfTextItem[],
  date: string,
  isServiceDate: (line: string) => { year?: number; month: number; day: number } | null
): WorshipService | null {
  const target = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!target) return null;
  const marker = items.find((item) => compact(item.text).includes("예배섬김"));
  if (!marker) return null;
  const onPage = items.filter((item) => item.page === marker.page);
  const center = (item: PdfTextItem) => item.along + item.width / 2;

  // Column headers, in reading order: 대표기도, 헌금위원, 헌금기도, 안내/뒷정리, 식당봉사, 예배를 위한 기도회.
  const headerWords = /^(대표|기도|헌금|위원|안내|뒷정리|식당|봉사|예배를|위한|기도회)$/;
  const header = onPage.filter((item) => headerWords.test(compact(item.text)) && item.down > marker.down && item.down < marker.down + marker.size * 6
    && item.along >= marker.along - marker.size);
  if (header.length < 6) return null;
  const columns: Array<{ center: number }> = [];
  for (const item of [...header].sort((x, y) => center(x) - center(y))) {
    const last = columns.at(-1);
    if (last && Math.abs(center(item) - last.center) < item.size * 2.2) continue;
    columns.push({ center: center(item) });
  }
  if (columns.length !== 6) return null;

  const dates = onPage
    .map((item) => ({ item, label: isServiceDate(item.text) }))
    // Only the table's own date column (under the "예배 섬김" heading); the same page
    // also has a calendar with the same dates.
    .filter((entry): entry is { item: PdfTextItem; label: { year?: number; month: number; day: number } } => Boolean(entry.label) && entry.item.down > marker.down
      && entry.item.down < marker.down + marker.size * 20
      && Math.abs(entry.item.along - marker.along) < marker.size * 2
      && center(entry.item) < columns[0].center - entry.item.size)
    .sort((x, y) => x.item.down - y.item.down);
  const index = dates.findIndex(({ label }) => (label.year === undefined || label.year === Number(target[1]))
    && label.month === Number(target[2]) && label.day === Number(target[3]));
  if (index < 0 || dates.filter(({ label }) => label.month === Number(target[2]) && label.day === Number(target[3])).length !== 1) return null;
  const row = dates[index].item;
  const previous = dates[index - 1]?.item;
  const next = dates[index + 1]?.item;
  const half = next ? (next.down - row.down) / 2 : previous ? (row.down - previous.down) / 2 : row.size * 2;
  const top = previous ? (previous.down + row.down) / 2 : row.down - half;
  const bottom = next ? (row.down + next.down) / 2 : row.down + half;
  const lastColumnEdge = columns[5].center + (columns[5].center - columns[4].center);

  const cells = columns.map(() => [] as PdfTextItem[]);
  for (const item of onPage) {
    if (item === row || item.down < top || item.down >= bottom) continue;
    const x = center(item);
    if (x < columns[0].center - (columns[1].center - columns[0].center) / 2 || x > lastColumnEdge) continue;
    let nearest = 0;
    columns.forEach((column, columnIndex) => { if (Math.abs(column.center - x) < Math.abs(columns[nearest].center - x)) nearest = columnIndex; });
    cells[nearest].push(item);
  }
  const cellText = (members: PdfTextItem[]) => {
    const lines: Array<{ down: number; members: PdfTextItem[] }> = [];
    for (const item of [...members].sort((x, y) => x.down - y.down)) {
      const line = lines.find((candidate) => Math.abs(candidate.down - item.down) < item.size * 0.6);
      if (line) line.members.push(item); else lines.push({ down: item.down, members: [item] });
    }
    // A wrapped cell continues the same value: "이혜경A"+"권사", "신상준,"+"백에스더".
    return lines.map((line) => joinLineItems(line.members, line.members[0].size))
      .reduce((text, line) => !text ? line : /[,，]$/.test(text) ? `${text} ${line}` : /^\(\d+청\)$/.test(compact(line)) ? `${text} ${line}` : `${text}${line}`, "")
      .replace(/,\s*/g, ", ").replace(/,\s*$/, "").trim();
  };
  const values = cells.map(cellText);
  if (values.filter(Boolean).length < 5) return null;
  return {
    representativePrayer: values[0],
    offeringMembers: values[1],
    offeringPrayer: values[2],
    guide: values[3],
    cleanup: values[3],
    mealService: values[4],
    prayerMeeting: values[5]
  };
}
