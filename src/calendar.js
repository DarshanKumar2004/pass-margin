const stamp = t => new Date(t).toISOString().replace(/[-:]|\.\d+/g, '');
const escape = s => s.replace(/[\\;,]/g, c => `\\${c}`).replace(/\n/g, '\\n');
// RFC 5545 lines hold at most 75 bytes, continued with a space.
const fold = line => {
  const out = []; let part = '', size = 0;
  for (const c of line) { const n = new TextEncoder().encode(c).length; if (size + n > 74) { out.push(part); part = ' '; size = 1; } part += c; size += n; }
  return [...out, part].join('\r\n');
};

/** An iCalendar file for one pass, with a reminder ten minutes before it rises. */
export function passEvent({ rise, set, title, text, now = Date.now() }) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//pass-margin//EN', 'BEGIN:VEVENT', `UID:${stamp(rise)}-${title.replace(/[^\w]+/g, '-')}@pass-margin`,
    `DTSTAMP:${stamp(now)}`, `DTSTART:${stamp(rise)}`, `DTEND:${stamp(set)}`, `SUMMARY:${escape(title)}`, `DESCRIPTION:${escape(text)}`,
    'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${escape(title)}`, 'TRIGGER:-PT10M', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR', ''].map(fold).join('\r\n');
}
