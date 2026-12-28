const statusElement = document.querySelector("#status");
const reportElement = document.querySelector("#report");
const rangeElement = document.querySelector("#range");
const currencyElement = document.querySelector("#currency");
const numberFormatter = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 2
});
let report = null;

function amount(value, currency, exponent) {
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency,
    minimumFractionDigits: exponent,
    maximumFractionDigits: exponent
  }).format(value / (10 ** exponent));
}

function textElement(tag, content, className) {
  const element = document.createElement(tag);
  element.textContent = content;
  if (className) element.className = className;
  return element;
}

function renderCandles(entry) {
  const container = document.querySelector("#candle-chart");
  const readings = document.querySelector("#readings");
  container.replaceChildren();
  readings.replaceChildren();

  if (entry.candles.length === 0) {
    container.append(textElement("p", "No Stripe balance activity in this period.", "empty-state"));
    return;
  }

  const width = Math.max(640, entry.candles.length * 76 + 100);
  const height = 280;
  const left = 72;
  const right = width - 18;
  const top = 22;
  const bottom = 232;
  const values = entry.candles.flatMap((candle) => [candle.low, candle.high, candle.open, candle.close]);
  let minValue = Math.min(0, ...values);
  let maxValue = Math.max(0, ...values);
  if (minValue === maxValue) maxValue = minValue + 100;
  const padding = Math.max((maxValue - minValue) * 0.08, 100);
  minValue -= padding;
  maxValue += padding;
  const yFor = (value) => bottom - ((value - minValue) / (maxValue - minValue)) * (bottom - top);

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `Weekly ${entry.currency} net earnings candlestick chart.`);
  svg.classList.add("candle-chart");
  const grid = document.createElementNS(svg.namespaceURI, "g");
  grid.classList.add("chart-grid");
  for (let tick = 0; tick < 5; tick += 1) {
    const value = minValue + (maxValue - minValue) * (tick / 4);
    const y = yFor(value);
    const line = document.createElementNS(svg.namespaceURI, "path");
    line.setAttribute("d", `M${left} ${y}H${right}`);
    grid.append(line);
    const label = document.createElementNS(svg.namespaceURI, "text");
    label.setAttribute("x", "4");
    label.setAttribute("y", String(y + 4));
    label.textContent = amount(value, entry.currency, entry.exponent);
    grid.append(label);
  }
  svg.append(grid);

  const candles = document.createElementNS(svg.namespaceURI, "g");
  candles.classList.add("candles");
  const step = (right - left) / entry.candles.length;
  entry.candles.forEach((candle, index) => {
    const x = left + step * (index + 0.5);
    const group = document.createElementNS(svg.namespaceURI, "g");
    group.classList.add("candle", candle.close >= candle.open ? "up" : "down");
    const title = document.createElementNS(svg.namespaceURI, "title");
    title.textContent = `${candle.startsAt}: open ${amount(candle.open, entry.currency, entry.exponent)}, high ${amount(candle.high, entry.currency, entry.exponent)}, low ${amount(candle.low, entry.currency, entry.exponent)}, close ${amount(candle.close, entry.currency, entry.exponent)}`;
    group.append(title);
    const wick = document.createElementNS(svg.namespaceURI, "path");
    wick.setAttribute("d", `M${x} ${yFor(candle.high)}V${yFor(candle.low)}`);
    group.append(wick);
    const body = document.createElementNS(svg.namespaceURI, "rect");
    const bodyTop = Math.min(yFor(candle.open), yFor(candle.close));
    const bodyHeight = Math.max(1, Math.abs(yFor(candle.open) - yFor(candle.close)));
    body.setAttribute("x", String(x - Math.min(14, step * 0.24)));
    body.setAttribute("y", String(bodyTop));
    body.setAttribute("width", String(Math.min(28, step * 0.48)));
    body.setAttribute("height", String(bodyHeight));
    group.append(body);
    const date = document.createElementNS(svg.namespaceURI, "text");
    date.setAttribute("x", String(x));
    date.setAttribute("y", String(height - 12));
    date.textContent = candle.startsAt.slice(5);
    date.classList.add("chart-date");
    group.append(date);
    candles.append(group);

    const row = document.createElement("tr");
    for (const value of [
      candle.startsAt,
      amount(candle.open, entry.currency, entry.exponent),
      amount(candle.high, entry.currency, entry.exponent),
      amount(candle.low, entry.currency, entry.exponent),
      amount(candle.close, entry.currency, entry.exponent)
    ]) {
      row.append(textElement("td", value));
    }
    readings.append(row);
  });
  svg.append(candles);
  container.append(svg);
}

function renderClients(entry) {
  const chart = document.querySelector("#client-chart");
  const empty = document.querySelector("#no-clients");
  chart.replaceChildren();
  empty.hidden = entry.clients.length > 0;
  if (entry.clients.length === 0) return;

  const maxAmount = Math.max(...entry.clients.map((client) => client.amount), 1);
  for (const client of entry.clients) {
    const column = document.createElement("div");
    column.className = "bar-column";
    const value = textElement("span", amount(client.amount, entry.currency, entry.exponent));
    const bar = document.createElement("i");
    bar.style.setProperty("--bar-height", `${Math.max(3, (client.amount / maxAmount) * 100)}%`);
    const label = textElement("small", client.label);
    label.title = client.label;
    column.append(value, bar, label);
    chart.append(column);
  }
}

function renderCurrency(currency) {
  const entry = report.currencies.find((item) => item.currency === currency);
  if (!entry) return;
  document.querySelector("#net-total").textContent = amount(entry.net, entry.currency, entry.exponent);
  renderCandles(entry);
  renderClients(entry);
}

async function loadReport() {
  statusElement.textContent = "Loading your Stripe data…";
  statusElement.className = "status";
  reportElement.hidden = true;
  try {
    const response = await fetch(`/api/summary?days=${encodeURIComponent(rangeElement.value)}`, {
      headers: { Accept: "application/json" },
      cache: "no-store"
    });
    if (response.status === 401) {
      window.location.assign("/auth/login");
      return;
    }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
    report = result;
    document.querySelector("#period-label").textContent = `Last ${numberFormatter.format(result.days)} days`;
    document.querySelector("#updated-at").textContent = `Updated ${new Date(result.asOf).toLocaleString()}`;
    currencyElement.replaceChildren();

    if (result.currencies.length === 0) {
      statusElement.textContent = "No Stripe activity was found for this period.";
      return;
    }

    for (const entry of result.currencies) {
      currencyElement.append(textElement("option", entry.currency));
      currencyElement.lastElementChild.value = entry.currency;
    }
    reportElement.hidden = false;
    statusElement.textContent = "";
    renderCurrency(currencyElement.value);
  } catch (error) {
    statusElement.textContent = error instanceof Error ? error.message : "Could not load Stripe data.";
    statusElement.className = "status status-error";
  }
}

rangeElement.addEventListener("change", loadReport);
currencyElement.addEventListener("change", () => renderCurrency(currencyElement.value));
document.querySelector("#logout").addEventListener("click", async () => {
  try {
    const response = await fetch("/auth/logout", {
      method: "POST",
      headers: { "Content-Type": "application/json" }
    });
    if (response.ok) {
      window.location.assign("/auth/login");
      return;
    }
    statusElement.textContent = "Sign-out failed. Close this tab to end your session.";
    statusElement.className = "status status-error";
  } catch {
    statusElement.textContent = "Sign-out failed because the dashboard could not be reached.";
    statusElement.className = "status status-error";
  }
});

loadReport();
