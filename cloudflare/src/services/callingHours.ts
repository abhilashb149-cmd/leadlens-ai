// Country-specific calling-hour checks (mirror of backend/app/services/calling_hours.py). Uses Intl time zones.
type Row = Record<string, any>;

const WD: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
const fmtCache = new Map<string, Intl.DateTimeFormat>();

export type Local = { y: number; mo: number; d: number; h: number; mi: number; s: number; wd: number; offsetMin: number };

export function localParts(at: Date, tz: string): Local {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short" });
    fmtCache.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(at).map(x => [x.type, x.value]));
  const l = { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second, wd: WD[p.weekday] };
  const asUtc = Date.UTC(l.y, l.mo - 1, l.d, l.h, l.mi, l.s);
  return { ...l, offsetMin: Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000) };
}

const p2 = (n: number) => String(n).padStart(2, "0");
export function localIso(l: Local): string {
  const o = Math.abs(l.offsetMin), sign = l.offsetMin < 0 ? "-" : "+";
  return `${l.y}-${p2(l.mo)}-${p2(l.d)}T${p2(l.h)}:${p2(l.mi)}:${p2(l.s)}${sign}${p2(Math.floor(o / 60))}:${p2(o % 60)}`;
}

/** The instant at local wall-clock y-mo-d h:mi in tz. */
export function zonedInstant(y: number, mo: number, d: number, h: number, mi: number, tz: string, sec = 0): Date {
  let t = Date.UTC(y, mo - 1, d, h, mi, sec);
  for (let i = 0; i < 2; i++) t = Date.UTC(y, mo - 1, d, h, mi, sec) - localParts(new Date(t), tz).offsetMin * 60000;
  return new Date(t);
}

function rule(country: string | null, cfg: Row): [string, Row] {
  const hours = cfg.calling_hours;
  let key = (country || "").trim().toLowerCase();
  key = (cfg.country_aliases || {})[key] ?? key;
  return key in hours ? [key, hours[key]] : ["default", hours.default];
}

export function callingWindow(country: string | null, at: Date, cfg: Row): Row {
  const [key, r] = rule(country, cfg);
  const tz = r.tz;
  const local = localParts(at, tz);
  const [sh, sm] = String(r.start).split(":").map(Number);
  const [eh, em] = String(r.end).split(":").map(Number);
  const days = new Set<number>(r.days ?? [0, 1, 2, 3, 4, 5, 6]);
  const mins = local.h * 60 + local.mi + local.s / 60;
  const inside = days.has(local.wd) && mins >= sh * 60 + sm && mins < eh * 60 + em;
  let nxt: string | null = null;
  if (!inside) {
    for (let i = 0; i < 8; i++) {
      const base = new Date(Date.UTC(local.y, local.mo - 1, local.d + i));
      const cand = zonedInstant(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), sh, sm, tz);
      const cl = localParts(cand, tz);
      if (cand.getTime() > at.getTime() && days.has(cl.wd)) { nxt = localIso(cl); break; }
    }
  }
  return { rule: key, timezone: tz, local_time: localIso(local), within_hours: inside, next_window_start: nxt, assumed_default: key === "default" };
}
