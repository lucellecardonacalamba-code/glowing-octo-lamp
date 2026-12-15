import { createClient } from '@supabase/supabase-js';
import { unzipSync } from 'fflate';
import { XMLParser } from 'fast-xml-parser';
import pg from 'pg';

const { Pool } = pg;
let pool;
let authClient;
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const MAX_IMPORT_ROWS = 20000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function clients() {
  const { SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_DB_URL } = process.env;
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_DB_URL) {
    throw new Error('Supabase environment variables are not configured.');
  }
  if (!pool) {
    pool = new Pool({
      connectionString: SUPABASE_DB_URL,
      ssl: { rejectUnauthorized: true },
      max: 3,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000
    });
  }
  if (!authClient) {
    authClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
  }
  const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
  return { db: pool, auth: authClient, anon };
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers }
  });
}

function cleanText(value, maxLength = 190) {
  const text = String(value ?? '').trim();
  if (!text || text.length > maxLength) {
    throw new HttpError(422, 'A required text value is empty or too long.');
  }
  return text;
}

function optionalId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

function csvRows(text) {
  const rows = [];
  let row = [];
  let value = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        value += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        value += character;
      }
    } else if (character === '"' && value === '') {
      quoted = true;
    } else if (character === ',') {
      row.push(value);
      value = '';
    } else if (character === '\n' || character === '\r') {
      row.push(value);
      value = '';
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      if (character === '\r' && text[index + 1] === '\n') index += 1;
    } else {
      value += character;
    }
  }
  if (quoted) throw new HttpError(422, 'The CSV file contains an unterminated quoted field.');
  if (value !== '' || row.length) {
    row.push(value);
    if (row.some((cell) => cell !== '')) rows.push(row);
  }
  return rows;
}

function dateValue(value) {
  const text = String(value ?? '').trim();
  if (/^\d+(\.\d+)?$/.test(text) && Number(text) > 20000 && Number(text) < 100000) {
    const date = new Date(Date.UTC(1899, 11, 30) + Math.round(Number(text) * 86400000));
    return date.toISOString().slice(0, 19).replace('T', ' ');
  }
  const date = new Date(text);
  if (!text || Number.isNaN(date.getTime())) throw new HttpError(422, 'A date/time value is invalid.');
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function validateZipSize(bytes) {
  const minimum = Math.max(0, bytes.length - 65557);
  let endOffset = -1;
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) {
      endOffset = offset;
      break;
    }
  }
  if (endOffset < 0) throw new Error('ZIP directory is missing.');
  const entries = bytes.readUInt16LE(endOffset + 10);
  const directorySize = bytes.readUInt32LE(endOffset + 12);
  const directoryOffset = bytes.readUInt32LE(endOffset + 16);
  if (entries > 1000 || entries === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new Error('ZIP directory exceeds the supported limits.');
  }
  if (directoryOffset + directorySize > endOffset) throw new Error('ZIP directory is invalid.');
  let cursor = directoryOffset;
  let expandedSize = 0;
  for (let index = 0; index < entries; index += 1) {
    if (cursor + 46 > endOffset || bytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('ZIP entry is invalid.');
    }
    const flags = bytes.readUInt16LE(cursor + 8);
    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    if (flags & 1 || uncompressedSize === 0xffffffff) throw new Error('Encrypted or oversized ZIP entries are not supported.');
    expandedSize += uncompressedSize;
    if (expandedSize > 50 * 1024 * 1024) throw new Error('Expanded workbook exceeds the 50 MB limit.');
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  if (cursor > directoryOffset + directorySize) throw new Error('ZIP directory length is invalid.');
}

function arrayValue(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function xmlText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return value.map(xmlText).join('');
  if ('#text' in value) return xmlText(value['#text']);
  if ('t' in value) return xmlText(value.t);
  if ('r' in value) return arrayValue(value.r).map((part) => xmlText(part.t)).join('');
  return '';
}

function spreadsheetColumnIndex(reference) {
  const match = /^([A-Z]+)/i.exec(String(reference || ''));
  if (!match) throw new Error('Worksheet cell reference is invalid.');
  return [...match[1].toUpperCase()].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

async function spreadsheetRows(bytes, extension) {
  try {
    if (extension === 'xlsx') {
      validateZipSize(bytes);
      const files = unzipSync(bytes);
      const decode = (path) => {
        const content = files[path];
        if (!content || content.length > 50 * 1024 * 1024) throw new Error(`Workbook part ${path} is missing or too large.`);
        return new TextDecoder().decode(content);
      };
      const parser = new XMLParser({
        ignoreAttributes: false,
        attributeNamePrefix: '@_',
        removeNSPrefix: true,
        textNodeName: '#text'
      });
      const workbook = parser.parse(decode('xl/workbook.xml')).workbook;
      const firstSheet = arrayValue(workbook?.sheets?.sheet)[0];
      const relationshipId = firstSheet?.['@_id'];
      if (!relationshipId) throw new Error('Workbook has no first worksheet.');
      const relationships = parser.parse(decode('xl/_rels/workbook.xml.rels')).Relationships;
      const relationship = arrayValue(relationships?.Relationship)
        .find((item) => item['@_Id'] === relationshipId);
      const target = String(relationship?.['@_Target'] || '');
      if (!target || target.startsWith('/') || target.split('/').includes('..')) {
        throw new Error('First worksheet target is invalid.');
      }
      const sheetPath = target.startsWith('xl/') ? target : `xl/${target}`;
      const sheet = parser.parse(decode(sheetPath)).worksheet;
      const strings = files['xl/sharedStrings.xml']
        ? arrayValue(parser.parse(decode('xl/sharedStrings.xml')).sst?.si).map(xmlText)
        : [];
      const sheetRows = arrayValue(sheet?.sheetData?.row);
      if (!sheetRows.length) throw new Error('The first worksheet is empty.');
      return sheetRows.map((row) => {
        const cells = [];
        for (const cell of arrayValue(row.c)) {
          const index = spreadsheetColumnIndex(cell['@_r']);
          const type = cell['@_t'];
          let value = cell.v ?? '';
          if (type === 's') value = strings[Number(value)] ?? '';
          else if (type === 'inlineStr') value = xmlText(cell.is);
          cells[index] = value;
        }
        return Array.from({ length: cells.length }, (_, index) => cells[index] ?? '');
      });
    }

    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      removeNSPrefix: true,
      textNodeName: '#text'
    });
    const document = parser.parse(bytes.toString('utf8'));
    const sheets = document.Workbook?.Worksheet;
    const sheet = Array.isArray(sheets) ? sheets[0] : sheets;
    const sourceRows = sheet?.Table?.Row;
    if (!sourceRows) throw new Error('The SpreadsheetML worksheet is empty.');
    return arrayValue(sourceRows).map((row) => {
      const cells = [];
      let column = 0;
      for (const cell of arrayValue(row.Cell)) {
        const explicitIndex = Number(cell['@_Index']);
        if (Number.isInteger(explicitIndex) && explicitIndex > 0) column = explicitIndex - 1;
        cells[column] = xmlText(cell.Data);
        column += 1;
      }
      return Array.from({ length: cells.length }, (_, index) => cells[index] ?? '');
    });
  } catch (error) {
    console.warn('Excel import parse failed:', error.message);
    throw new HttpError(422, 'The Excel file could not be read. Use .xlsx or Excel SpreadsheetML .xls.');
  }
}

function escapeCsv(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function escapeXml(value) {
  return String(value ?? '').replace(/[<>&'"]/g, (character) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;'
  })[character]);
}

function exportResponse(rows, format) {
  const headers = [
    'dataset_id', 'dataset_name', 'variable', 'location', 'latitude', 'longitude',
    'date_time', 'measurement', 'unit', 'data_source', 'quality_status'
  ];
  if (format === 'excel') {
    const xmlRows = [headers, ...rows.map((row) => headers.map((header) => row[header] ?? ''))]
      .map((row) => `<Row>${row.map((value) => {
        const numeric = value !== '' && value !== null && Number.isFinite(Number(value));
        return `<Cell><Data ss:Type="${numeric ? 'Number' : 'String'}">${escapeXml(value)}</Data></Cell>`;
      }).join('')}</Row>`).join('');
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Weather"><Table>${xmlRows}</Table></Worksheet></Workbook>`,
      { headers: { 'content-type': 'application/vnd.ms-excel; charset=utf-8', 'content-disposition': 'attachment; filename="weathercast-report.xls"' } }
    );
  }
  const output = [headers, ...rows.map((row) => headers.map((header) => row[header] ?? ''))]
    .map((row) => row.map(escapeCsv).join(',')).join('\r\n');
  return new Response(output, {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="weathercast-report.csv"' }
  });
}

async function currentUser(request, required = false) {
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
  if (!token) {
    if (required) throw new HttpError(401, 'Sign in is required.');
    return null;
  }
  const { auth, db } = clients();
  const { data, error } = await auth.auth.getUser(token);
  if (error || !data.user) {
    if (required) throw new HttpError(401, 'Your sign-in has expired. Sign in again.');
    return null;
  }
  const result = await db.query(
    'SELECT id,name,email,role,active FROM profiles WHERE auth_user_id=$1 LIMIT 1',
    [data.user.id]
  );
  const profile = result.rows[0];
  if (!profile || !profile.active) throw new HttpError(401, 'This account is inactive or is not configured.');
  return profile;
}

async function requireAdmin(request) {
  const user = await currentUser(request, true);
  if (user.role !== 'admin') throw new HttpError(401, 'Administrator sign-in is required.');
  return user;
}

async function logActivity(db, user, action, details = null, ipAddress = null) {
  await db.query(
    'INSERT INTO activity_logs (user_id,action,details,ip_address) VALUES ($1,$2,$3,$4)',
    [user?.id ?? null, action, details ? JSON.stringify(details) : null, ipAddress]
  );
}

async function profileForAuthUser(db, authUserId) {
  const result = await db.query(
    'SELECT id,name,email,role,active FROM profiles WHERE auth_user_id=$1 LIMIT 1',
    [authUserId]
  );
  return result.rows[0] ?? null;
}

function publicUser(profile) {
  return { id: Number(profile.id), name: profile.name, role: profile.role };
}

async function handleAction(request, url, context) {
  const action = url.searchParams.get('action') || '';
  const { db, auth, anon } = clients();
  const params = url.searchParams;
  const method = request.method.toUpperCase();

  switch (action) {
    case 'register': {
      if (method !== 'POST') throw new HttpError(405, 'Use POST to create an account.');
      const input = await request.json();
      const name = cleanText(input.name, 120);
      const email = String(input.email ?? '').trim().toLowerCase();
      const password = String(input.password ?? '');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 190) {
        throw new HttpError(422, 'Enter a valid email address.');
      }
      if (password.length < 12) throw new HttpError(422, 'Passwords must be at least 12 characters.');
      const existing = await db.query('SELECT id FROM profiles WHERE email=$1', [email]);
      if (existing.rowCount) throw new HttpError(409, 'An account with that email already exists.');
      const created = await auth.auth.admin.createUser({
        email, password, email_confirm: true, user_metadata: { name }
      });
      if (created.error) {
        if (created.error.code === 'email_exists') throw new HttpError(409, 'An account with that email already exists.');
        throw created.error;
      }
      const user = created.data.user;
      try {
        await db.query(
          "INSERT INTO profiles (auth_user_id,name,email,role) VALUES ($1,$2,$3,'viewer')",
          [user.id, name, email]
        );
      } catch (error) {
        await auth.auth.admin.deleteUser(user.id);
        throw error;
      }
      const signedIn = await anon.auth.signInWithPassword({ email, password });
      if (signedIn.error || !signedIn.data.session) {
        throw new Error('Account was created, but automatic sign-in failed. Sign in manually.');
      }
      const profile = await profileForAuthUser(db, user.id);
      await logActivity(db, profile, 'account_registered', null, context.ip);
      return json({
        user: publicUser(profile),
        accessToken: signedIn.data.session.access_token,
        refreshToken: signedIn.data.session.refresh_token
      }, 201);
    }

    case 'login': {
      if (method !== 'POST') throw new HttpError(405, 'Use POST to sign in.');
      const input = await request.json();
      const email = String(input.email ?? '').trim().toLowerCase();
      const { data, error } = await anon.auth.signInWithPassword({
        email, password: String(input.password ?? '')
      });
      if (error || !data.session) throw new HttpError(401, 'Email or password is incorrect.');
      const profile = await profileForAuthUser(db, data.user.id);
      if (!profile || !profile.active) {
        await anon.auth.signOut();
        throw new HttpError(401, 'This account is inactive or is not configured.');
      }
      await logActivity(db, profile, 'sign_in', null, context.ip);
      return json({
        user: publicUser(profile),
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token
      });
    }

    case 'refresh': {
      if (method !== 'POST') throw new HttpError(405, 'Use POST to refresh a session.');
      const input = await request.json();
      const { data, error } = await anon.auth.refreshSession({ refresh_token: input.refreshToken });
      if (error || !data.session) throw new HttpError(401, 'Your sign-in has expired. Sign in again.');
      const profile = await profileForAuthUser(db, data.user.id);
      if (!profile || !profile.active) throw new HttpError(401, 'This account is inactive or is not configured.');
      return json({
        user: publicUser(profile),
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token
      });
    }

    case 'logout': {
      if (method !== 'POST') throw new HttpError(405, 'Use POST to sign out.');
      const user = await currentUser(request);
      if (user) {
        await logActivity(db, user, 'sign_out', null, context.ip);
        const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
        if (token) {
          const { error } = await auth.auth.admin.signOut(token, 'global');
          if (error) throw error;
        }
      }
      return json({ ok: true });
    }

    case 'session': {
      const hasToken = Boolean(request.headers.get('authorization'));
      const user = await currentUser(request, hasToken);
      return json({ user: user ? publicUser(user) : null, csrfToken: null });
    }

    case 'dashboard': {
      const cached = await db.query(
        "SELECT result_json FROM analytics_results WHERE metric_key='dashboard-v1' AND expires_at>NOW()"
      );
      if (cached.rowCount) return json(cached.rows[0].result_json);
      const counts = await db.query(
        `SELECT (SELECT COUNT(*) FROM datasets)::int AS datasets,
                (SELECT COUNT(*) FROM weather_records)::int AS observations,
                (SELECT COUNT(*) FROM locations)::int AS locations,
                (SELECT COUNT(*) FROM weather_stations WHERE status='active')::int AS stations`
      );
      const metrics = await db.query(
        `SELECT d.variable,AVG(r.measurement) AS average_value,SUM(r.measurement) AS total_value,
                MAX(r.measurement) AS max_value,MIN(r.measurement) AS min_value
         FROM weather_records r JOIN datasets d ON d.id=r.dataset_id
         WHERE d.variable=ANY($1::text[]) GROUP BY d.variable`,
        [['Temperature', 'Rainfall', 'Relative humidity']]
      );
      const values = Object.fromEntries(metrics.rows.map((row) => [row.variable, row]));
      const monthly = await db.query(
        `SELECT EXTRACT(MONTH FROM r.observed_at)::int AS month_number,AVG(r.measurement) AS temperature
         FROM weather_records r JOIN datasets d ON d.id=r.dataset_id
         WHERE d.variable='Temperature' GROUP BY month_number ORDER BY month_number`
      );
      const stats = {
        ...counts.rows[0],
        averageTemperature: Number(Number(values.Temperature?.average_value ?? 0).toFixed(1)),
        totalRainfall: Number(Number(values.Rainfall?.total_value ?? 0).toFixed(0)),
        averageHumidity: Number(Number(values['Relative humidity']?.average_value ?? 0).toFixed(1)),
        highestTemperature: Number(Number(values.Temperature?.max_value ?? 0).toFixed(1)),
        lowestTemperature: Number(Number(values.Temperature?.min_value ?? 0).toFixed(1)),
        monthly: monthly.rows
      };
      await db.query(
        `INSERT INTO analytics_results (metric_key,result_json,expires_at)
         VALUES ('dashboard-v1',$1::jsonb,NOW()+INTERVAL '5 minutes')
         ON CONFLICT (metric_key) DO UPDATE SET result_json=EXCLUDED.result_json,
           calculated_at=NOW(),expires_at=EXCLUDED.expires_at`,
        [JSON.stringify(stats)]
      );
      return json(stats);
    }

    case 'datasets': {
      const page = Math.max(1, Number.parseInt(params.get('page') || '1', 10) || 1);
      const perPage = Math.min(100, Math.max(10, Number.parseInt(params.get('per_page') || '20', 10) || 20));
      const filters = [];
      const values = [];
      const addFilter = (sql, value) => { values.push(value); filters.push(sql.replace('?', `$${values.length}`)); };
      const search = (params.get('q') || '').trim();
      if (search) {
        values.push(`%${search}%`);
        const index = values.length;
        filters.push(`(d.name ILIKE $${index} OR d.variable ILIKE $${index} OR l.name ILIKE $${index})`);
      }
      for (const [key, column] of [['variable', 'd.variable'], ['location', 'l.name']]) {
        const filter = (params.get(key) || '').trim();
        if (filter) addFilter(`${column}=?`, filter);
      }
      const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
      const count = await db.query(
        `SELECT COUNT(*)::int AS total FROM datasets d JOIN locations l ON l.id=d.location_id ${where}`,
        values
      );
      const total = count.rows[0].total;
      const offset = (page - 1) * perPage;
      const result = await db.query(
        `SELECT d.id,d.name,d.variable,d.interval_name,d.description,l.name AS location,l.latitude,l.longitude,
                COUNT(r.id)::int AS observations,MIN(r.observed_at) AS first_observed,MAX(r.observed_at) AS last_observed
         FROM datasets d JOIN locations l ON l.id=d.location_id
         LEFT JOIN weather_records r ON r.dataset_id=d.id ${where}
         GROUP BY d.id,l.id ORDER BY d.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, perPage, offset]
      );
      return json({ items: result.rows, total, page, perPage });
    }

    case 'filters': {
      const [variables, locations] = await Promise.all([
        db.query('SELECT DISTINCT variable FROM datasets ORDER BY variable'),
        db.query('SELECT id,name,latitude,longitude FROM locations ORDER BY name')
      ]);
      return json({ variables: variables.rows.map((row) => row.variable), locations: locations.rows });
    }

    case 'compare': {
      const ids = [...new Set((params.get('ids') || '').split(',').map(Number).filter((id) => Number.isInteger(id) && id > 0))];
      if (ids.length < 2 || ids.length > 5) throw new HttpError(422, 'Select between two and five datasets to compare.');
      const sameVariable = await db.query('SELECT COUNT(DISTINCT variable)::int AS count FROM datasets WHERE id=ANY($1::bigint[])', [ids]);
      if (sameVariable.rows[0].count !== 1) {
        throw new HttpError(422, 'Compare datasets with the same weather variable so their units are compatible.');
      }
      const rows = await db.query(
        `SELECT d.id AS dataset_id,d.name,d.variable,r.observed_at::date AS day,AVG(r.measurement) AS value
         FROM datasets d JOIN weather_records r ON r.dataset_id=d.id
         WHERE d.id=ANY($1::bigint[])
           AND r.observed_at >= (SELECT MAX(observed_at)-INTERVAL '120 days' FROM weather_records WHERE dataset_id=ANY($1::bigint[]))
         GROUP BY d.id,d.name,d.variable,day ORDER BY day DESC LIMIT 600`,
        [ids]
      );
      const series = {};
      for (const row of rows.rows.reverse()) {
        const id = row.dataset_id;
        series[id] ??= { name: row.name, variable: row.variable, points: {} };
        series[id].points[String(row.day).slice(0, 10)] = Number(row.value);
      }
      return json({ series });
    }

    case 'trends': {
      const variable = (params.get('variable') || 'Temperature').trim();
      const locationId = optionalId(params.get('location_id'));
      const period = ['monthly', 'yearly'].includes(params.get('period')) ? params.get('period') : 'daily';
      const format = period === 'monthly' ? 'YYYY-MM' : (period === 'yearly' ? 'YYYY' : 'YYYY-MM-DD');
      const aggregate = ['Rainfall', 'Precipitation', 'Evaporation'].includes(variable) && period !== 'daily' ? 'SUM' : 'AVG';
      const values = [variable];
      const locationFilter = locationId > 0 ? `AND r.location_id=$${values.push(locationId)}` : '';
      const limit = period === 'daily' ? 120 : 180;
      const rows = await db.query(
        `SELECT TO_CHAR(r.observed_at,'${format}') AS label,${aggregate}(r.measurement) AS value
         FROM weather_records r JOIN datasets d ON d.id=r.dataset_id
         WHERE d.variable=$1 ${locationFilter}
         GROUP BY label ORDER BY label DESC LIMIT ${limit}`,
        values
      );
      const ordered = rows.rows.reverse();
      return json({ labels: ordered.map((row) => row.label), values: ordered.map((row) => Number(row.value)) });
    }

    case 'map': {
      const variable = (params.get('variable') || 'Temperature').trim();
      const locationId = optionalId(params.get('location_id'));
      const result = await db.query(
        `SELECT l.id AS location_id,l.name,l.country,l.latitude,l.longitude,
                AVG(latest.measurement) AS value,MAX(latest.observed_at) AS latest
         FROM locations l
         JOIN datasets d ON d.location_id=l.id AND d.variable=$1
         JOIN LATERAL (
           SELECT r.measurement,r.observed_at FROM weather_records r
           WHERE r.dataset_id=d.id ORDER BY r.observed_at DESC LIMIT 1
         ) latest ON TRUE
         WHERE ($2=0 OR l.id=$2)
         GROUP BY l.id,l.name,l.country,l.latitude,l.longitude ORDER BY l.name`,
        [variable, locationId]
      );
      return json({ variable, items: result.rows });
    }

    case 'forecast': {
      const variable = (params.get('variable') || 'Temperature').trim();
      const locationId = optionalId(params.get('location_id'));
      const period = params.get('period') === 'monthly' ? 'monthly' : 'daily';
      const timeExpression = period === 'monthly' ? "DATE_TRUNC('month',r.observed_at)" : 'DATE_TRUNC(\'day\',r.observed_at)';
      const aggregate = period === 'monthly' && ['Rainfall', 'Precipitation', 'Evaporation'].includes(variable) ? 'SUM' : 'AVG';
      const limit = period === 'monthly' ? 120 : 90;
      const values = [variable];
      const locationFilter = locationId > 0 ? `AND r.location_id=$${values.push(locationId)}` : '';
      const rows = await db.query(
        `SELECT ${timeExpression} AS day,${aggregate}(r.measurement) AS value
         FROM weather_records r JOIN datasets d ON d.id=r.dataset_id
         WHERE d.variable=$1 ${locationFilter}
         GROUP BY ${timeExpression} ORDER BY day DESC LIMIT ${limit}`,
        values
      );
      const history = rows.rows.reverse();
      if (history.length < 3) throw new HttpError(422, 'At least three historical observations are required to forecast this selection.');
      const valuesY = history.map((row) => Number(row.value));
      const n = valuesY.length;
      const meanX = (n - 1) / 2;
      const meanY = valuesY.reduce((sum, value) => sum + value, 0) / n;
      let numerator = 0;
      let denominator = 0;
      valuesY.forEach((value, index) => {
        numerator += (index - meanX) * (value - meanY);
        denominator += (index - meanX) ** 2;
      });
      const slope = denominator ? numerator / denominator : 0;
      const intercept = meanY - slope * meanX;
      const squaredError = valuesY.reduce((sum, value, index) => sum + (value - (intercept + slope * index)) ** 2, 0);
      const uncertainty = Math.sqrt(squaredError / Math.max(1, n - 2));
      const lastDate = new Date(history[n - 1].day);
      const steps = period === 'monthly' ? 12 : 14;
      const forecast = [];
      for (let step = 1; step <= steps; step += 1) {
        const estimate = intercept + slope * (n - 1 + step);
        const margin = Math.max(uncertainty, 0.05) * (1 + 0.08 * step);
        const date = new Date(lastDate);
        if (period === 'monthly') date.setUTCMonth(date.getUTCMonth() + step);
        else date.setUTCDate(date.getUTCDate() + step);
        forecast.push({
          day: date.toISOString().slice(0, 10),
          value: Number(estimate.toFixed(2)),
          lower: Number((estimate - margin).toFixed(2)),
          upper: Number((estimate + margin).toFixed(2))
        });
      }
      const variation = Math.sqrt(valuesY.reduce((sum, value) => sum + (value - meanY) ** 2, 0) / n);
      const accuracy = variation > 0 ? Math.max(0, Math.min(100, (1 - uncertainty / variation) * 100)) : 0;
      return json({
        method: 'Ordinary least-squares linear regression',
        period,
        horizon: steps,
        disclaimer: `Estimates based on historical ${period} averages; uncertainty bands widen with forecast horizon. Not an official warning or operational forecast.`,
        accuracy: Number(accuracy.toFixed(1)),
        rmse: Number(uncertainty.toFixed(2)),
        history: history.map((row) => ({
          day: new Date(row.day).toISOString().slice(0, 10), value: Number(Number(row.value).toFixed(2))
        })),
        forecast
      });
    }

    case 'export': {
      const datasetId = optionalId(params.get('dataset_id'));
      const result = await db.query(
        `SELECT d.id AS dataset_id,d.name AS dataset_name,d.variable,l.name AS location,
                l.latitude,l.longitude,r.observed_at AS date_time,r.measurement,r.unit,
                ds.name AS data_source,r.quality_status
         FROM weather_records r JOIN datasets d ON d.id=r.dataset_id
         JOIN locations l ON l.id=r.location_id LEFT JOIN data_sources ds ON ds.id=r.data_source_id
         WHERE ($1=0 OR d.id=$1) ORDER BY r.observed_at DESC LIMIT 50000`,
        [datasetId]
      );
      return exportResponse(result.rows, params.get('format') === 'excel' ? 'excel' : 'csv');
    }

    case 'import': {
      if (method !== 'POST') throw new HttpError(405, 'Use POST to import a CSV file.');
      const user = await requireAdmin(request);
      const form = await request.formData();
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function') throw new HttpError(422, 'Select a readable CSV or Excel file to import.');
      if (file.size > MAX_IMPORT_BYTES) throw new HttpError(413, 'The import file exceeds the 5 MB Netlify limit.');
      const extension = String(file.name || '').split('.').pop().toLowerCase();
      if (!['csv', 'xls', 'xlsx'].includes(extension)) throw new HttpError(422, 'Choose a CSV, .xlsx, or .xls file.');
      const bytes = Buffer.from(await file.arrayBuffer());
      let rows;
      if (extension === 'csv') {
        rows = csvRows(bytes.toString('utf8').replace(/^\uFEFF/, ''));
      } else {
        rows = await spreadsheetRows(bytes, extension);
      }
      const headers = (rows.shift() || []).map((value) => String(value).trim());
      const required = ['variable', 'location', 'date_time', 'measurement', 'unit'];
      if (required.some((header) => !headers.includes(header))) {
        throw new HttpError(422, 'The file must contain: variable, location, date_time, measurement, unit.');
      }
      const indexes = Object.fromEntries(headers.map((header, index) => [header, index]));
      if (rows.length > MAX_IMPORT_ROWS) throw new HttpError(413, 'The import exceeds the 20,000 row Netlify limit.');
      const [locations, sources] = await Promise.all([
        db.query('SELECT id,name FROM locations'),
        db.query('SELECT id,name FROM data_sources')
      ]);
      const locationIds = new Map(locations.rows.map((row) => [row.name, row.id]));
      const sourceIds = new Map(sources.rows.map((row) => [row.name, row.id]));
      const defaultSourceId = sourceIds.get('WeatherCast Demonstration Archive') || null;
      const client = await db.connect();
      let imported = 0;
      const datasetIds = new Map();
      try {
        await client.query('BEGIN');
        let batch = [];
        const flush = async () => {
          if (!batch.length) return;
          const values = [];
          const tuples = batch.map((record, rowIndex) => {
            const placeholders = record.map((value, columnIndex) => {
              values.push(value);
              return `$${rowIndex * 7 + columnIndex + 1}`;
            });
            return `(${placeholders.join(',')})`;
          });
          await client.query(
            `INSERT INTO weather_records (dataset_id,location_id,observed_at,measurement,unit,data_source_id,quality_status)
             VALUES ${tuples.join(',')}
             ON CONFLICT (dataset_id,observed_at) DO UPDATE SET measurement=EXCLUDED.measurement,
               unit=EXCLUDED.unit,data_source_id=EXCLUDED.data_source_id,quality_status=EXCLUDED.quality_status`,
            values
          );
          batch = [];
        };
        for (const row of rows) {
          if (!row || row.every((cell) => String(cell ?? '').trim() === '')) continue;
          if (row.length !== headers.length) throw new HttpError(422, 'A row has a different number of values than the header.');
          const variable = cleanText(row[indexes.variable], 100);
          const location = cleanText(row[indexes.location], 150);
          const locationId = locationIds.get(location);
          if (!locationId) throw new HttpError(422, `Unknown location "${location}". Add it before importing.`);
          const measurement = Number(row[indexes.measurement]);
          if (!Number.isFinite(measurement)) throw new HttpError(422, 'A measurement is not a valid finite number.');
          const unit = cleanText(row[indexes.unit], 30);
          const date = dateValue(row[indexes.date_time]);
          const datasetKey = `${variable}\u0000${locationId}`;
          if (!datasetIds.has(datasetKey)) {
            const dataset = await client.query(
              `INSERT INTO datasets (name,variable,location_id,interval_name,description)
               VALUES ($1,$2,$3,'daily','Imported weather observations.')
               ON CONFLICT (variable,location_id,interval_name) DO UPDATE SET name=EXCLUDED.name
               RETURNING id`,
              [`${variable} â€” ${location} (daily)`, variable, locationId]
            );
            datasetIds.set(datasetKey, dataset.rows[0].id);
          }
          const sourceName = indexes.data_source === undefined ? '' : String(row[indexes.data_source] ?? '').trim();
          if (sourceName && !sourceIds.has(sourceName)) throw new HttpError(422, `Unknown data source "${sourceName}".`);
          let quality = indexes.quality_status === undefined ? '' : String(row[indexes.quality_status] ?? '').trim();
          if (!quality) quality = 'pending';
          if (!['verified', 'estimated', 'flagged', 'pending'].includes(quality)) {
            throw new HttpError(422, 'Quality status must be verified, estimated, flagged, or pending.');
          }
          batch.push([
            datasetIds.get(datasetKey), locationId, date, measurement, unit,
            sourceIds.get(sourceName) || defaultSourceId, quality
          ]);
          imported += 1;
          if (batch.length >= 300) await flush();
        }
        await flush();
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      await db.query("DELETE FROM analytics_results WHERE metric_key='dashboard-v1'");
      await logActivity(db, user, 'csv_import', { rows: imported, filename: String(file.name || '').slice(0, 200) }, context.ip);
      return json({ ok: true, imported });
    }

    case 'update-dataset': {
      if (method !== 'POST') throw new HttpError(405, 'Use POST to update a dataset.');
      const user = await requireAdmin(request);
      const input = await request.json();
      const id = Number(input.id);
      const name = cleanText(input.name, 190);
      const description = String(input.description ?? '').trim();
      if (!Number.isInteger(id) || id < 1) throw new HttpError(422, 'A valid dataset ID is required.');
      if (description.length > 2000) throw new HttpError(422, 'The dataset description cannot exceed 2,000 characters.');
      const update = await db.query('UPDATE datasets SET name=$1,description=$2 WHERE id=$3', [name, description, id]);
      if (!update.rowCount) {
        const exists = await db.query('SELECT id FROM datasets WHERE id=$1', [id]);
        if (!exists.rowCount) throw new HttpError(404, 'Dataset not found.');
      }
      await logActivity(db, user, 'dataset_updated', { dataset_id: id }, context.ip);
      return json({ ok: true });
    }

    case 'delete-dataset': {
      if (method !== 'POST') throw new HttpError(405, 'Use POST to delete a dataset.');
      const user = await requireAdmin(request);
      const input = await request.json();
      const id = Number(input.id);
      if (!Number.isInteger(id) || id < 1) throw new HttpError(422, 'A valid dataset ID is required.');
      const result = await db.query('DELETE FROM datasets WHERE id=$1', [id]);
      if (!result.rowCount) throw new HttpError(404, 'Dataset not found.');
      await db.query("DELETE FROM analytics_results WHERE metric_key='dashboard-v1'");
      await logActivity(db, user, 'dataset_deleted', { dataset_id: id }, context.ip);
      return json({ ok: true });
    }

    case 'admin-management': {
      await requireAdmin(request);
      const [stations, locations, users, quality] = await Promise.all([
        db.query(
          `SELECT s.id,s.station_code,s.name,s.status,s.installed_at,l.name AS location
           FROM weather_stations s JOIN locations l ON l.id=s.location_id
           ORDER BY l.name,s.station_code LIMIT 200`
        ),
        db.query('SELECT id,name,country,latitude,longitude FROM locations ORDER BY name LIMIT 200'),
        db.query('SELECT id,name,email,role,active,created_at FROM profiles ORDER BY id DESC LIMIT 100'),
        db.query('SELECT quality_status,COUNT(*)::int AS observations FROM weather_records GROUP BY quality_status')
      ]);
      return json({ stations: stations.rows, locations: locations.rows, users: users.rows, quality: quality.rows });
    }

    case 'create-location': {
      if (method !== 'POST') throw new HttpError(405, 'Use POST to create a location.');
      const user = await requireAdmin(request);
      const input = await request.json();
      const name = cleanText(input.name, 150);
      const country = cleanText(input.country, 100);
      const latitude = Number(input.latitude);
      const longitude = Number(input.longitude);
      const timezone = String(input.timezone || 'UTC').trim();
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
        throw new HttpError(422, 'Enter valid coordinates (latitude -90 to 90, longitude -180 to 180).');
      }
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: timezone });
      } catch {
        throw new HttpError(422, 'Enter a recognized IANA time zone, such as America/Toronto.');
      }
      try {
        const result = await db.query(
          'INSERT INTO locations (name,country,latitude,longitude,timezone) VALUES ($1,$2,$3,$4,$5) RETURNING id',
          [name, country, latitude, longitude, timezone]
        );
        await db.query("DELETE FROM analytics_results WHERE metric_key='dashboard-v1'");
        await logActivity(db, user, 'location_created', { location_id: result.rows[0].id, name }, context.ip);
        return json({ ok: true, id: Number(result.rows[0].id) }, 201);
      } catch (error) {
        if (error.code === '23505') throw new HttpError(409, 'That location already exists.');
        throw error;
      }
    }

    case 'create-station': {
      if (method !== 'POST') throw new HttpError(405, 'Use POST to create a station.');
      const user = await requireAdmin(request);
      const input = await request.json();
      const locationId = Number(input.location_id);
      const stationCode = cleanText(input.station_code, 60);
      const name = cleanText(input.name, 150);
      if (!Number.isSafeInteger(locationId) || locationId < 1) {
        throw new HttpError(422, 'Choose an existing location for this station.');
      }
      const exists = await db.query('SELECT id FROM locations WHERE id=$1', [locationId]);
      if (!exists.rowCount) throw new HttpError(422, 'Choose an existing location for this station.');
      try {
        const result = await db.query(
          "INSERT INTO weather_stations (location_id,station_code,name,status,installed_at) VALUES ($1,$2,$3,'active',CURRENT_DATE) RETURNING id",
          [locationId, stationCode, name]
        );
        await db.query("DELETE FROM analytics_results WHERE metric_key='dashboard-v1'");
        await logActivity(db, user, 'station_created', { station_id: result.rows[0].id, station_code: stationCode }, context.ip);
        return json({ ok: true, id: Number(result.rows[0].id) }, 201);
      } catch (error) {
        if (error.code === '23505') throw new HttpError(409, 'That station code is already in use.');
        throw error;
      }
    }

    case 'set-station-status': {
      if (method !== 'POST') throw new HttpError(405, 'Use POST to update a station.');
      const user = await requireAdmin(request);
      const input = await request.json();
      const id = Number(input.id);
      const status = String(input.status ?? '');
      if (!Number.isInteger(id) || id < 1 || !['active', 'maintenance', 'inactive'].includes(status)) {
        throw new HttpError(422, 'Choose a valid station and status.');
      }
      const result = await db.query('UPDATE weather_stations SET status=$1 WHERE id=$2', [status, id]);
      if (!result.rowCount) {
        const exists = await db.query('SELECT id FROM weather_stations WHERE id=$1', [id]);
        if (!exists.rowCount) throw new HttpError(404, 'Station not found.');
      }
      await db.query("DELETE FROM analytics_results WHERE metric_key='dashboard-v1'");
      await logActivity(db, user, 'station_status_changed', { station_id: id, status }, context.ip);
      return json({ ok: true });
    }

    case 'create-user': {
      if (method !== 'POST') throw new HttpError(405, 'Use POST to create an account.');
      const actor = await requireAdmin(request);
      const input = await request.json();
      const name = cleanText(input.name, 120);
      const email = String(input.email ?? '').trim().toLowerCase();
      const password = String(input.password ?? '');
      const role = String(input.role || 'viewer');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 190) throw new HttpError(422, 'Enter a valid email address.');
      if (password.length < 12) throw new HttpError(422, 'Passwords must be at least 12 characters.');
      if (!['admin', 'analyst', 'viewer'].includes(role)) throw new HttpError(422, 'Choose a valid account role.');
      const existing = await db.query('SELECT id,auth_user_id FROM profiles WHERE email=$1', [email]);
      if (existing.rows[0]?.auth_user_id) throw new HttpError(409, 'An account with that email already exists.');
      const created = await auth.auth.admin.createUser({
        email, password, email_confirm: true, user_metadata: { name }
      });
      if (created.error) {
        if (created.error.code === 'email_exists') throw new HttpError(409, 'An authentication account with that email already exists.');
        throw created.error;
      }
      let profile;
      try {
        if (existing.rows[0]) {
          const updated = await db.query(
            'UPDATE profiles SET auth_user_id=$1,name=$2,role=$3,active=TRUE WHERE id=$4 RETURNING id',
            [created.data.user.id, name, role, existing.rows[0].id]
          );
          profile = updated.rows[0];
        } else {
          const inserted = await db.query(
            'INSERT INTO profiles (auth_user_id,name,email,role) VALUES ($1,$2,$3,$4) RETURNING id',
            [created.data.user.id, name, email, role]
          );
          profile = inserted.rows[0];
        }
      } catch (error) {
        await auth.auth.admin.deleteUser(created.data.user.id);
        throw error;
      }
      await logActivity(db, actor, 'user_created', { user_id: profile.id, role }, context.ip);
      return json({ ok: true, id: Number(profile.id) }, 201);
    }

    case 'set-user-status': {
      if (method !== 'POST') throw new HttpError(405, 'Use POST to update an account.');
      const actor = await requireAdmin(request);
      const input = await request.json();
      const id = Number(input.id);
      const active = input.active;
      if (!Number.isInteger(id) || id < 1 || typeof active !== 'boolean') {
        throw new HttpError(422, 'Choose a valid account and active status.');
      }
      if (id === Number(actor.id) && !active) throw new HttpError(422, 'You cannot deactivate your own administrator account.');
      const result = await db.query('UPDATE profiles SET active=$1 WHERE id=$2', [active, id]);
      if (!result.rowCount) throw new HttpError(404, 'Account not found.');
      await logActivity(db, actor, 'user_status_changed', { user_id: id, active }, context.ip);
      return json({ ok: true });
    }

    case 'activity': {
      await requireAdmin(request);
      const result = await db.query(
        `SELECT a.id,a.action,a.details,a.ip_address,a.created_at,p.name AS user_name
         FROM activity_logs a LEFT JOIN profiles p ON p.id=a.user_id ORDER BY a.id DESC LIMIT 100`
      );
      return json({
        items: result.rows.map((row) => ({
          ...row,
          details: row.details ? JSON.stringify(row.details) : null
        }))
      });
    }

    default:
      throw new HttpError(404, 'Unknown API action.');
  }
}

export default async (request, context) => {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': process.env.ALLOWED_ORIGIN || '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'authorization,content-type',
        'access-control-max-age': '86400'
      }
    });
  }
  try {
    return await handleAction(request, url, { ip: context.ip || null });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (status >= 500) console.error('WeatherCast API error:', error);
    return json({
      error: status === 500
        ? 'The request could not be completed. Check the server configuration and try again.'
        : error.message
    }, status);
  }
};

export { csvRows, dateValue, spreadsheetRows };
