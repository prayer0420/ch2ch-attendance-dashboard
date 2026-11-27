import { inflateRawSync } from "node:zlib";
import { isChecked, parseCsv } from "@/lib/attendance-input-parser";
import type { JournalAccounting } from "@/lib/worship-journal-accounting";
import type { WorshipJournalSheetOutput } from "@/lib/worship-journal-google-api";

export type FamilyAttendance = {
  family: string;
  service13: number;
  service4: number;
  familyMeeting: number;
};

export type AttendanceSummary = {
  service13: number;
  service13Online: number;
  service4: number;
  service4Online: number;
  familyMeeting: number;
  families: FamilyAttendance[];
};

export type NewFamilyEntry = {
  name: string;
  generation: string;
  inviter: string;
  relationship: string;
  note: string;
};

export type GraduateEntry = {
  name: string;
  generation: string;
  family: string;
};

export type WorshipService = {
  representativePrayer: string;
  offeringMembers: string;
  offeringPrayer: string;
  guide: string;
  cleanup: string;
  mealService: string;
  prayerMeeting: string;
};

export type AttendanceSourceAudit = Omit<AttendanceSummary, "families"> & {
  excludedVisitorRows: number;
  excludedVisitorService4: number;
  // Checked rows the family parser cannot count (no usable name or family), with sheet cells,
  // so a count mismatch can point the user at the exact row to fix.
  uncountedRows: Array<{ family: string; nameCell: string; checkedCells: string[]; reason: string }>;
};

const ATTENDANCE_KEY_OFFSET = { service13: [1, 2], service13Online: [3], service4: [4, 5], service4Online: [6], familyMeeting: [7] } as const;

function sheetColumn(index: number) {
  let label = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + ((n - 1) % 26)) + label;
  return label;
}

export type WorshipExtraction = {
  format: "hwp" | "pdf";
  requiresReview: true;
  evidenceLines: string[];
};

export type WorshipJournal = {
  id: string;
  date: string;
  author: string;
  createdAt: string;
  source: {
    attendanceSheetUrl: string;
    attendanceSheetTab: string;
    hwpFileName?: string;
    bulletinFileName?: string;
    bulletinFormat?: "hwp" | "pdf";
  };
  attendance: AttendanceSummary;
  newFamilies: NewFamilyEntry[];
  graduates: GraduateEntry[];
  sermon: { title: string; passage: string; preacher: string };
  service: WorshipService;
  announcements: string[];
  extraction?: WorshipExtraction;
  accounting?: JournalAccounting;
  outputSheet?: WorshipJournalSheetOutput;
};

const FAMILY_COLUMN_LIMIT = 120;
const FAMILY_BLOCK_WIDTH = 8;

export function isWorshipBulletinFileName(fileName: string) {
  return /\.(hwp|pdf)$/i.test(fileName.trim());
}

function isFamilyLabel(value: unknown) {
  const text = String(value ?? "").replace(/\s+/g, "").trim();
  return Boolean(text) && (text.endsWith("네") || text.includes("가족") || text.includes("임원"));
}

function cleanFamilyLabel(value: unknown) {
  const text = String(value ?? "").replace(/\s+/g, "").trim();
  if (text === "새가족반공부중") return "새가족반";
  if (text === "새가족반결석중") return "새가족반 결석중";
  if (text === "새가족반방문자") return "새가족 방문자";
  return text;
}

export function isExcludedAttendanceFamily(value: unknown) {
  const text = String(value ?? "").replace(/\s+/g, "").trim();
  return text.includes("새가족") && text.includes("방문자");
}

function isName(value: unknown) {
  const text = String(value ?? "").trim();
  if (!text || /^(TRUE|FALSE|O|X|V)$/i.test(text)) return false;
  if (isFamilyLabel(text)) return false;
  return /[가-힣A-Za-z]/.test(text);
}

export function parseJournalAttendanceCsv(csv: string): AttendanceSummary {
  const rows = parseCsv(csv);
  if (rows.length < 2) throw new Error("출석 시트에서 읽을 수 있는 행을 찾지 못했습니다.");

  const header = rows[0] ?? [];
  const starts: number[] = [];
  for (let column = 0; column < Math.min(header.length, FAMILY_COLUMN_LIMIT); column += FAMILY_BLOCK_WIDTH) {
    if (isFamilyLabel(header[column])) starts.push(column);
  }
  if (!starts.length) throw new Error("가족별 출석 블록을 찾지 못했습니다. '가장체크' 탭인지 확인해 주세요.");

  const headerFamilyCounts = new Map<string, number>();
  starts.forEach((column) => {
    const family = cleanFamilyLabel(header[column]);
    headerFamilyCounts.set(family, (headerFamilyCounts.get(family) ?? 0) + 1);
  });
  const activeFamilies = starts.map((column) => cleanFamilyLabel(header[column]));
  const people: Array<{
    family: string;
    name: string;
    service13: boolean;
    service13Online: boolean;
    service4: boolean;
    service4Online: boolean;
    familyMeeting: boolean;
  }> = [];

  for (const row of rows.slice(1)) {
    const familyLabels = starts.filter((column) => isFamilyLabel(row[column]));
    if (familyLabels.length >= 2) {
      starts.forEach((column, index) => {
        if (isFamilyLabel(row[column])) activeFamilies[index] = cleanFamilyLabel(row[column]);
      });
      continue;
    }

    starts.forEach((column, index) => {
      if (isFamilyLabel(row[column]) && !row.slice(column + 1, column + FAMILY_BLOCK_WIDTH).some(isChecked)) {
        activeFamilies[index] = cleanFamilyLabel(row[column]);
        return;
      }

      const name = String(row[column] ?? "").trim();
      if (!isName(name)) return;
      const family = activeFamilies[index];
      if (!family || isExcludedAttendanceFamily(family)) return;

      const item = {
        family,
        name,
        service13: isChecked(row[column + 1]) || isChecked(row[column + 2]),
        service13Online: isChecked(row[column + 3]),
        service4: isChecked(row[column + 4]) || isChecked(row[column + 5]),
        service4Online: isChecked(row[column + 6]),
        familyMeeting: isChecked(row[column + 7])
      };
      people.push(item);
    });
  }

  const familyOrder: string[] = [];
  const familyMap = new Map<string, FamilyAttendance>();
  for (const person of people) {
    if (!familyMap.has(person.family)) {
      familyOrder.push(person.family);
      familyMap.set(person.family, { family: person.family, service13: 0, service4: 0, familyMeeting: 0 });
    }
    const family = familyMap.get(person.family)!;
    if (person.service13) family.service13 += 1;
    if (person.service4) family.service4 += 1;
    if (person.familyMeeting) family.familyMeeting += 1;
  }

  const all = people;
  const orderedFamilies = familyOrder.filter((family) => (headerFamilyCounts.get(family) ?? 0) <= 1);
  orderedFamilies.push(...familyOrder.filter((family) => (headerFamilyCounts.get(family) ?? 0) > 1));

  return {
    service13: all.filter((person) => person.service13).length,
    service13Online: all.filter((person) => person.service13Online).length,
    service4: all.filter((person) => person.service4).length,
    service4Online: all.filter((person) => person.service4Online).length,
    familyMeeting: all.filter((person) => person.familyMeeting).length,
    families: orderedFamilies.map((family) => familyMap.get(family)!)
  };
}

export function auditJournalAttendanceCsv(csv: string): AttendanceSourceAudit {
  const rows = parseCsv(csv);
  const header = rows[0] ?? [];
  const starts: number[] = [];
  for (let column = 0; column < Math.min(header.length, FAMILY_COLUMN_LIMIT); column += FAMILY_BLOCK_WIDTH) {
    if (isFamilyLabel(header[column])) starts.push(column);
  }
  if (!starts.length) throw new Error("출석 시트 검증용 가족 블록을 찾지 못했습니다.");

  const activeFamilies = starts.map((column) => cleanFamilyLabel(header[column]));
  const result: AttendanceSourceAudit = {
    service13: 0,
    service13Online: 0,
    service4: 0,
    service4Online: 0,
    familyMeeting: 0,
    excludedVisitorRows: 0,
    excludedVisitorService4: 0,
    uncountedRows: []
  };

  for (const [rowOffset, row] of rows.slice(1).entries()) {
    const sheetRow = rowOffset + 2; // header is row 1
    const familyLabels = starts.filter((column) => isFamilyLabel(row[column]));
    if (familyLabels.length >= 2) {
      starts.forEach((column, index) => {
        if (isFamilyLabel(row[column])) activeFamilies[index] = cleanFamilyLabel(row[column]);
      });
      continue;
    }
    starts.forEach((column, index) => {
      if (isFamilyLabel(row[column]) && !row.slice(column + 1, column + FAMILY_BLOCK_WIDTH).some(isChecked)) {
        activeFamilies[index] = cleanFamilyLabel(row[column]);
        return;
      }
      const attendance = {
        service13: isChecked(row[column + 1]) || isChecked(row[column + 2]),
        service13Online: isChecked(row[column + 3]),
        service4: isChecked(row[column + 4]) || isChecked(row[column + 5]),
        service4Online: isChecked(row[column + 6]),
        familyMeeting: isChecked(row[column + 7])
      };
      if (!Object.values(attendance).some(Boolean)) return;
      if (isExcludedAttendanceFamily(activeFamilies[index])) {
        result.excludedVisitorRows += 1;
        if (attendance.service4) result.excludedVisitorService4 += 1;
        return;
      }
      (Object.keys(attendance) as Array<keyof typeof attendance>).forEach((key) => {
        if (attendance[key]) result[key] += 1;
      });
      const name = String(row[column] ?? "").trim();
      if (!isName(name) || !activeFamilies[index]) {
        result.uncountedRows.push({
          family: activeFamilies[index] || "(가족 없음)",
          nameCell: `${sheetColumn(column)}${sheetRow}`,
          checkedCells: (Object.keys(ATTENDANCE_KEY_OFFSET) as Array<keyof typeof ATTENDANCE_KEY_OFFSET>)
            .flatMap((key) => ATTENDANCE_KEY_OFFSET[key].filter((offset) => isChecked(row[column + offset])).map((offset) => `${sheetColumn(column + offset)}${sheetRow}`)),
          reason: !name ? "이름 칸이 비어 있음" : isFamilyLabel(name) ? `이름 '${name}'이 가족 이름처럼 보임` : `이름 '${name}'을 사람 이름으로 읽지 못함`
        });
      }
    });
  }
  return result;
}

function cleanParagraph(value: string) {
  return value
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[汤氠漠杳捤獥捯瑢\s]+(?=\d+\.)/, "")
    .trim();
}

// HWP extended/inline controls occupy eight UTF-16 units. Their payload is
// binary metadata, not text (decoding it as text introduces spurious names).
export function decodeHwpParagraph(payload: Buffer) {
  const characters: string[] = [];
  for (let offset = 0; offset + 1 < payload.length;) {
    const code = payload.readUInt16LE(offset);
    if ((code >= 1 && code <= 9) || code === 11 || code === 12 || (code >= 14 && code <= 23)) {
      if (code === 9) characters.push(" ");
      offset += 16;
    } else {
      characters.push(code < 32 ? " " : String.fromCharCode(code));
      offset += 2;
    }
  }
  return cleanParagraph(characters.join(""));
}

export function extractHwpParagraphs(buffer: Buffer) {
  const CFB = eval("require")("cfb") as {
    read: (input: Buffer, options: { type: string }) => unknown;
    find: (file: unknown, name: string) => { content: Buffer } | null;
  };
  const file = CFB.read(buffer, { type: "buffer" });
  const header = CFB.find(file, "FileHeader")?.content;
  const section = CFB.find(file, "Section0")?.content;
  if (!header || !section) throw new Error("HWP 본문을 찾지 못했습니다. HWP 5.x 형식인지 확인해 주세요.");

  let body = section;
  if (header.length < 40) throw new Error("올바르지 않은 HWP 헤더입니다.");
  if ((header.readUInt32LE(36) & 1) === 1) body = inflateRawSync(section, { maxOutputLength: 64 * 1024 * 1024 });

  const paragraphs: string[] = [];
  let offset = 0;
  while (offset + 4 <= body.length) {
    const record = body.readUInt32LE(offset);
    const tag = record & 0x3ff;
    let size = record >>> 20;
    offset += 4;
    if (size === 0xfff) {
      if (offset + 4 > body.length) break;
      size = body.readUInt32LE(offset);
      offset += 4;
    }
    if (offset + size > body.length) break;
    if (tag === 67) {
      const text = decodeHwpParagraph(body.subarray(offset, offset + size));
      if (text && !/^[汤氠漠杳捤獥汤捯瑢\s]+$/.test(text)) paragraphs.push(text);
    }
    offset += size;
  }
  return paragraphs;
}

// Dates in the service table are row boundaries, including the next week's row.
// Do not infer a column/row from proximity when text extraction loses the layout.
export function serviceDateLine(line: string) {
  const normalized = line.replace(/\s+/g, "").replace(/^(?:이번주|금주|다음주|차주)[:：]?/, "");
  const match = /^(?:(\d{4})[년./-])?(\d{1,2})[월./-](\d{1,2})(?:일|\.)?(?:\([일월화수목금토](?:요일|주일)?\)|\(주일\)|주일)?$/.exec(normalized);
  if (!match) return null;
  const year = match[1] ? Number(match[1]) : undefined;
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year ?? 2000, month - 1, day));
  if (parsed.getUTCMonth() + 1 !== month || parsed.getUTCDate() !== day) return null;
  return { year, month, day };
}

function serviceSectionEnd(line: string) {
  return /^(?:(?:주보)?광고(?:사항)?|미리미리광고|예배순서|(?:4부)?청년예배말씀|.*월일정)$/.test(line.replace(/\s+/g, ""));
}

function serviceRowBoundary(line: string) {
  return Boolean(serviceDateLine(line)) || /^(?:이번\s*주|금주|다음\s*주|차주)(?:\s|[:：]|$)/.test(line)
    || /^(?:\d{4}\s*[년./-]\s*)?\d{1,2}\s*[월./-]\s*\d{1,2}(?:\D|$)/.test(line);
}

function extractSermon(paragraphs: string[]) {
  const marker = paragraphs.findIndex((line) => line.includes("청년예배 말씀"));
  const nearby = marker >= 0 ? paragraphs.slice(marker + 1, marker + 16) : paragraphs;
  const passageIndex = nearby.findIndex((line) => /^\(?\s*[가-힣]+\s*\d+[:：]\d+/.test(line));
  if (passageIndex >= 0) {
    const passageLine = nearby[passageIndex];
    return {
      title: passageIndex > 0 ? nearby[passageIndex - 1] : "",
      passage: passageLine.replace(/^\(|\)$/g, "").replace(/,\s*(구약|신약).*$/, ""),
      preacher: nearby.slice(passageIndex + 1).find((line) => /(목사|전도사|장로)/.test(line)) ?? ""
    };
  }

  const bookIndex = nearby.findIndex((line) => /(?:전서|후서|복음|기|편|장|서)$/.test(line));
  if (bookIndex >= 0) {
    const title = nearby.slice(0, bookIndex).find((line) => !/^\d+$/.test(line)) ?? "";
    const preacherIndex = nearby.findIndex((line, index) => index > bookIndex && /(목사|전도사|장로)/.test(line));
    const passageSource = nearby.slice(bookIndex, preacherIndex >= 0 ? preacherIndex : bookIndex + 7).join(" ");
    const verse = passageSource.match(/\d+[:：]\d+(?:\s*[~～-]\s*\d+)?/)?.[0]?.replace("：", ":") ?? "";
    return {
      title,
      passage: verse ? `${nearby[bookIndex]} ${verse}` : nearby[bookIndex],
      preacher: preacherIndex >= 0 ? nearby[preacherIndex] : ""
    };
  }

  return { title: "", passage: "", preacher: paragraphs.find((line) => /(목사|전도사)\s*$/.test(line)) ?? "" };
}

function extractService(paragraphs: string[], date: string): WorshipService {
  const empty: WorshipService = {
    representativePrayer: "",
    offeringMembers: "",
    offeringPrayer: "",
    guide: "",
    cleanup: "",
    mealService: "",
    prayerMeeting: ""
  };
  const marker = paragraphs.findIndex((line) => line.replace(/\s+/g, "").includes("예배섬김"));
  if (marker < 0) return empty;
  const target = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!target) return empty;
  const section: string[] = [];
  for (const line of paragraphs.slice(marker + 1, marker + 60)) {
    if (serviceSectionEnd(line)) break;
    section.push(line);
  }
  // If dates are adjacent column headers, even the last date cannot safely own
  // the following text. Do not reinterpret that layout as sequential date rows.
  if (section.some((line, index) => index > 0 && serviceDateLine(line) && serviceDateLine(section[index - 1]))) return empty;
  const matches = section.flatMap((line, index) => {
    const label = serviceDateLine(line);
    return label && (label.year === undefined || label.year === Number(target[1]))
      && label.month === Number(target[2]) && label.day === Number(target[3]) ? [index] : [];
  });
  // Missing or duplicated dates must be reviewed, never replaced with next week.
  if (matches.length !== 1) return empty;
  const dateIndex = matches[0];

  const cells: string[] = [];
  for (const line of section.slice(dateIndex + 1, dateIndex + 12)) {
    if (serviceRowBoundary(line)) break;
    cells.push(line);
  }
  // Adjacent date headers/column-major extraction cannot prove whose values follow.
  // Keep the service fields empty so required-field validation blocks publishing.
  if (cells.length < 6) return empty;
  // Columns: 대표기도 [(N청)] · 헌금위원 · 헌금기도 · 안내/뒷정리 · 식당봉사 · 기도회.
  // Read them by position. Any column may hold a family ("○○네"), including
  // 헌금기도, so a family name must not be treated as the start of the 안내 column.
  // Only 헌금위원 can wrap onto extra lines, and a wrapped line ends with a comma.
  const prayerGroup = cells[1]?.replace(/\s+/g, "").match(/^(?:\((\d+)청\)|청\((\d+)\))$/);
  const representativePrayer = prayerGroup ? `${cells[0]} (${prayerGroup[1] ?? prayerGroup[2]}청)` : (cells[0] ?? "");
  let index = prayerGroup ? 2 : 1;
  const offeringMembers = [cells[index++] ?? ""];
  while (index < cells.length && /,\s*$/.test(offeringMembers.at(-1) ?? "")) offeringMembers.push(cells[index++]);
  const rest = cells.slice(index);
  if (rest.length < 4) return empty;
  return {
    representativePrayer,
    offeringMembers: offeringMembers.join(" ").replace(/,\s*/g, ", ").trim(),
    offeringPrayer: rest[0],
    guide: rest[1],
    cleanup: rest[1],
    mealService: rest[2],
    prayerMeeting: rest.slice(3).join(", ")
  };
}

function compactTiming(lines: string[]) {
  const source = lines.join(" ");
  const dates = source.match(/\d{1,2}\/\d{1,2}(?:\([^)]*\))?(?:\s*[~～-]\s*\d{1,2}(?:\/\d{1,2})?(?:\([^)]*\))?)?/g) ?? [];
  const times = source.match(/(?:오전|오후|새벽|저녁)\s*\d{1,2}시(?:\s*\d{1,2}분)?/g) ?? [];
  return Array.from(new Set([...dates, ...times])).slice(0, 3).join(" · ");
}

function extractAnnouncements(paragraphs: string[]) {
  const compact = (value: string) => value.replace(/\s+/g, "").trim();
  const start = paragraphs.findIndex((line) => /^(?:주보)?광고(?:사항)?$/.test(compact(line)) && !compact(line).includes("미리미리"));
  if (start < 0) return [];
  const endOffset = paragraphs.slice(start + 1).findIndex((line) => compact(line).includes("미리미리광고") || /(?:20\d{2}\s*년?\s*)?\d{1,2}\s*[~-]\s*\d{1,2}\s*월?\s*일정/.test(line) || /^20\d{2}\s+\d{1,2}\s*[~-]\s*\d{1,2}$/.test(line));
  const section = paragraphs.slice(start + 1, endOffset >= 0 ? start + 1 + endOffset : start + 200);
  const groups: Array<{ title: string; lines: string[]; number: number }> = [];
  const pending: string[] = [];
  for (const line of section) {
    const cleanLine = line.trim();
    // Same character set as before; ordered so Tailwind does not read it as a CSS class.
    if (!cleanLine || /^[,!·•:-]+$/.test(cleanLine) || /^\d+\s*$/.test(cleanLine)) continue;
    const match = cleanLine.match(/^\s*(\d{1,2})\s*([.)])\s*(?:\d+\.\s*)?(.*)/);
    // "1) 정기연습" inside item 7 is a sub-step, not item 8. A ")" number starts a
    // new item only when it continues the item numbering (previous item + 1).
    const current = groups.at(-1);
    if (match && match[2] === ")" && current && Number(match[1]) !== current.number + 1) {
      current.lines.push(cleanLine);
      continue;
    }
    if (match) {
      let prefix = pending.splice(0).join(" ").trim();
      const previous = groups.at(-1);
      if (previous?.lines.length) {
        const candidate = previous.lines.at(-1) ?? "";
        if (/(?:월.*(?:시상|축하)|학교|모집|구합니다|기도회)$/.test(candidate)) {
          previous.lines.pop();
          prefix = candidate;
        }
      }
      const suffix = match[3].trim();
      const title = /^\d{1,2}$/.test(suffix) && prefix ? `${suffix}${prefix}` : [suffix, prefix].filter(Boolean).join(" ");
      groups.push({ title, lines: [], number: Number(match[1]) });
    } else if (groups.length) {
      groups[groups.length - 1].lines.push(cleanLine);
    } else {
      pending.push(cleanLine);
    }
  }
  return groups.map((group) => {
    const parts = [group.title, ...group.lines].map((part) => part.replace(/[ \t]+/g, " ").trim()).filter(Boolean);
    return parts.join("\n").trim();
  }).filter(Boolean);
}

export function parseHwpWorshipInfo(buffer: Buffer, date: string) {
  const paragraphs = extractHwpParagraphs(buffer);
  return {
    sermon: extractSermon(paragraphs),
    service: extractService(paragraphs, date),
    announcements: extractAnnouncements(paragraphs),
    extraction: { format: "hwp", requiresReview: true, evidenceLines: paragraphs } satisfies WorshipExtraction
  };
}

export function parsePdfWorshipText(text: string, date: string) {
  const paragraphs = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (paragraphs.join("").replace(/\s/g, "").length < 10) {
    throw new Error("PDF에서 읽을 수 있는 텍스트를 찾지 못했습니다. 스캔 PDF는 이름을 추정하지 않으므로 한컴에서 텍스트형 PDF로 다시 저장해 주세요.");
  }
  return {
    sermon: extractSermon(paragraphs),
    service: extractService(paragraphs, date),
    announcements: extractAnnouncements(paragraphs),
    extraction: { format: "pdf", requiresReview: true, evidenceLines: paragraphs } satisfies WorshipExtraction
  };
}

export async function parsePdfWorshipInfo(buffer: Buffer, date: string) {
  // Position-based layout first (matches the HWP paragraphs); the old flat text
  // extraction is only a fallback if pdfjs itself cannot load or read the file.
  let layout: Awaited<ReturnType<typeof import("@/lib/worship-journal-pdf").pdfTextLayout>> | null = null;
  const pdf = await import("@/lib/worship-journal-pdf");
  try { layout = await pdf.pdfTextLayout(buffer); } catch (error) {
    console.warn(`[worship-journal] PDF layout extraction failed; using flat text fallback: ${error instanceof Error ? error.message : error}`);
    layout = null;
  }
  if (layout && layout.lines.join("").replace(/\s/g, "").length >= 10) {
    const result = parsePdfWorshipText(layout.lines.join("\n"), date);
    const tableService = pdf.extractServiceFromPdfItems(layout.items, date, serviceDateLine);
    return tableService ? { ...result, service: tableService } : result;
  }
  const pdfParse = eval("require")("pdf-parse") as (input: Buffer) => Promise<{ text?: string }>;
  const parsed = await pdfParse(buffer);
  return parsePdfWorshipText(parsed.text ?? "", date);
}
