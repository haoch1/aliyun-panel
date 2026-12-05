const currencyFormatters = new Map<string, Intl.NumberFormat>();

function getCurrencyFormatter(currency: string): Intl.NumberFormat {
  let formatter = currencyFormatters.get(currency);
  if (!formatter) {
    formatter = new Intl.NumberFormat("zh-CN", {
      style: "currency",
      currency,
      currencyDisplay: "code",
    });
    currencyFormatters.set(currency, formatter);
  }
  return formatter;
}

export function money(value: number | null | undefined, currency: string) {
  if (value == null || !Number.isFinite(value)) return "待同步";
  const code = currency || "CNY";
  try {
    return getCurrencyFormatter(code).format(value);
  } catch {
    return value.toFixed(2) + " " + code;
  }
}
