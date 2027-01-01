import axios from 'axios';

export function holidaySourceUrl(country, year) {
  return `https://nagerholidays.com/api/v4/Holidays/${country}/${year}`;
}

// Keep the existing internal holiday shape. V4 supplies English names only.
export async function fetchHolidayRows(country, year) {
  if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country) || !/^\d{4}$/.test(String(year))) {
    throw new Error('Invalid holiday request');
  }
  const { data: rows } = await axios.get(holidaySourceUrl(country, year), {
    timeout: 8000, maxContentLength: 1000000, maxRedirects: 0,
  });
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('Missing holiday data');
  const subdivision = new RegExp(`^${country}-[A-Z0-9]{1,6}$`);
  return rows.map(row => {
    if (!row || typeof row.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)
      || row.countryCode !== country || typeof row.nationalHoliday !== 'boolean'
      || typeof row.name !== 'string' || !row.name.trim()
      || !Array.isArray(row.holidayTypes) || row.holidayTypes.length === 0
      || !row.holidayTypes.every(type => typeof type === 'string' && type.length > 0)
      || (row.subdivisionCodes != null && (!Array.isArray(row.subdivisionCodes)
        || !row.subdivisionCodes.every(code => typeof code === 'string' && subdivision.test(code))))) {
      throw new Error('Invalid holiday data');
    }
    const date = new Date(`${row.date}T00:00:00.000Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== row.date || date.getUTCFullYear() !== Number(year)) {
      throw new Error('Invalid holiday date');
    }
    return {
      date: row.date, name: row.name, localName: row.name, countryCode: country,
      global: row.nationalHoliday, counties: row.subdivisionCodes ?? null, types: row.holidayTypes,
    };
  });
}
