<?php
declare(strict_types=1);

session_set_cookie_params([
    'lifetime' => 0,
    'path' => '/',
    'secure' => !empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off',
    'httponly' => true,
    'samesite' => 'Lax',
]);
session_start();
require_once __DIR__ . '/config.php';

function logActivity(string $action, array $details = []): void
{
    $statement = db()->prepare('INSERT INTO activity_logs (user_id,action,details,ip_address) VALUES (?,?,?,?)');
    $statement->execute([
        $_SESSION['user_id'] ?? null,
        $action,
        $details ? json_encode($details, JSON_UNESCAPED_SLASHES) : null,
        $_SERVER['REMOTE_ADDR'] ?? null,
    ]);
}

function requireWriteAccess(): void
{
    requireAdmin();
    $headers = function_exists('getallheaders') ? getallheaders() : [];
    $provided = $headers['X-CSRF-Token'] ?? $headers['x-csrf-token'] ?? '';
    if (empty($_SESSION['csrf_token']) || !hash_equals($_SESSION['csrf_token'], (string)$provided)) {
        jsonResponse(['error' => 'The security token is invalid. Refresh and sign in again.'], 403);
    }
}

function cleanText(string $value, int $max = 190): string
{
    $value = trim($value);
    if ($value === '' || strlen($value) > $max) {
        throw new InvalidArgumentException('A required text value is empty or too long.');
    }
    return $value;
}

function excelColumnIndex(string $reference): int
{
    if (!preg_match('/^([A-Z]+)/i', $reference, $matches)) {
        throw new InvalidArgumentException('An Excel cell has an invalid column reference.');
    }
    $index = 0;
    foreach (str_split(strtoupper($matches[1])) as $letter) {
        $index = $index * 26 + ord($letter) - 64;
    }
    return $index - 1;
}

function excelXmlToCsvStream(string $path, string $extension)
{
    if (!class_exists(DOMDocument::class)) {
        throw new InvalidArgumentException('PHP XML extensions are required to read Excel workbooks.');
    }
    $document = new DOMDocument();
    $document->resolveExternals = false;
    $document->substituteEntities = false;
    $temporary = fopen('php://temp/maxmemory:2097152', 'w+b');

    if ($extension === 'xlsx') {
        if (!class_exists(ZipArchive::class)) {
            fclose($temporary);
            throw new InvalidArgumentException('Enable PHP ZipArchive to import .xlsx workbooks.');
        }
        $zip = new ZipArchive();
        if ($zip->open($path) !== true) {
            fclose($temporary);
            throw new InvalidArgumentException('The Excel workbook could not be opened.');
        }
        $sheetStat = $zip->statName('xl/worksheets/sheet1.xml');
        if (!$sheetStat || $sheetStat['size'] > 50 * 1024 * 1024) {
            $zip->close();
            fclose($temporary);
            throw new InvalidArgumentException('The first worksheet is missing or exceeds the 50 MB expanded limit.');
        }
        $sheetXml = $zip->getFromName('xl/worksheets/sheet1.xml');
        $strings = [];
        $sharedStat = $zip->statName('xl/sharedStrings.xml');
        if ($sharedStat) {
            if ($sharedStat['size'] > 50 * 1024 * 1024) {
                $zip->close();
                fclose($temporary);
                throw new InvalidArgumentException('The Excel shared strings exceed the 50 MB expanded limit.');
            }
            $sharedXml = $zip->getFromName('xl/sharedStrings.xml');
            if ($sharedXml === false || !$document->loadXML($sharedXml, LIBXML_NONET | LIBXML_NOBLANKS)) {
                $zip->close();
                fclose($temporary);
                throw new InvalidArgumentException('The Excel shared strings are not valid XML.');
            }
            $xpath = new DOMXPath($document);
            $xpath->registerNamespace('m', (string)$document->documentElement->namespaceURI);
            foreach ($xpath->query('//m:si') as $item) {
                $text = '';
                foreach ($xpath->query('.//m:t', $item) as $part) {
                    $text .= $part->textContent;
                }
                $strings[] = $text;
            }
        }
        if ($sheetXml === false || !$document->loadXML($sheetXml, LIBXML_NONET | LIBXML_NOBLANKS)) {
            $zip->close();
            fclose($temporary);
            throw new InvalidArgumentException('The first Excel worksheet is not valid XML.');
        }
        $zip->close();
        $xpath = new DOMXPath($document);
        $xpath->registerNamespace('m', (string)$document->documentElement->namespaceURI);
        foreach ($xpath->query('//m:sheetData/m:row') as $rowNode) {
            $cells = [];
            foreach ($xpath->query('./m:c', $rowNode) as $cell) {
                $index = excelColumnIndex($cell->getAttribute('r'));
                $type = $cell->getAttribute('t');
                if ($type === 'inlineStr') {
                    $value = '';
                    foreach ($xpath->query('.//m:is//m:t', $cell) as $part) {
                        $value .= $part->textContent;
                    }
                } else {
                    $valueNode = $xpath->query('./m:v', $cell)->item(0);
                    $value = $valueNode ? $valueNode->textContent : '';
                    if ($type === 's') {
                        $value = $strings[(int)$value] ?? '';
                    }
                }
                $cells[$index] = $value;
            }
            if ($cells) {
                ksort($cells);
                fputcsv($temporary, array_replace(array_fill(0, max(array_keys($cells)) + 1, ''), $cells));
            } else {
                fputcsv($temporary, []);
            }
        }
    } elseif ($extension === 'xls') {
        $xml = file_get_contents($path);
        if ($xml === false || strlen($xml) > 50 * 1024 * 1024 || !$document->loadXML($xml, LIBXML_NONET | LIBXML_NOBLANKS)) {
            fclose($temporary);
            throw new InvalidArgumentException('This .xls file is not a supported Excel SpreadsheetML workbook.');
        }
        $xpath = new DOMXPath($document);
        $xpath->registerNamespace('ss', 'urn:schemas-microsoft-com:office:spreadsheet');
        $rows = $xpath->query('//ss:Worksheet[1]/ss:Table/ss:Row');
        if (!$rows || $rows->length === 0) {
            fclose($temporary);
            throw new InvalidArgumentException('The Excel workbook contains no worksheet rows.');
        }
        foreach ($rows as $rowNode) {
            $cells = [];
            $column = 0;
            foreach ($xpath->query('./ss:Cell', $rowNode) as $cell) {
                $explicitIndex = $cell->getAttributeNS('urn:schemas-microsoft-com:office:spreadsheet', 'Index');
                if ($explicitIndex !== '') {
                    $column = max(0, (int)$explicitIndex - 1);
                }
                $data = $xpath->query('./ss:Data', $cell)->item(0);
                $cells[$column] = $data ? $data->textContent : '';
                $column++;
            }
            fputcsv($temporary, $cells);
        }
    } else {
        fclose($temporary);
        throw new InvalidArgumentException('Choose a CSV, .xlsx, or Excel SpreadsheetML .xls file.');
    }

    rewind($temporary);
    return $temporary;
}

$action = (string)($_GET['action'] ?? '');
$pdo = null;
try {
    $pdo = db();
    switch ($action) {
        case 'register':
            if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
                jsonResponse(['error' => 'Use POST to create an account.'], 405);
            }
            $input = json_decode((string)file_get_contents('php://input'), true) ?: [];
            $name = cleanText((string)($input['name'] ?? ''), 120);
            $email = strtolower(trim((string)($input['email'] ?? '')));
            $password = (string)($input['password'] ?? '');
            if (!filter_var($email, FILTER_VALIDATE_EMAIL) || strlen($email) > 190) {
                jsonResponse(['error' => 'Enter a valid email address.'], 422);
            }
            if (strlen($password) < 12) {
                jsonResponse(['error' => 'Passwords must be at least 12 characters.'], 422);
            }
            $exists = $pdo->prepare('SELECT id FROM users WHERE email=?');
            $exists->execute([$email]);
            if ($exists->fetchColumn()) {
                jsonResponse(['error' => 'An account with that email already exists.'], 409);
            }
            $insert = $pdo->prepare("INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,'viewer')");
            $insert->execute([$name, $email, password_hash($password, PASSWORD_DEFAULT)]);
            $userId = (int)$pdo->lastInsertId();
            session_regenerate_id(true);
            $_SESSION['user_id'] = $userId;
            $_SESSION['role'] = 'viewer';
            $_SESSION['user_name'] = $name;
            $_SESSION['csrf_token'] = bin2hex(random_bytes(32));
            logActivity('account_registered');
            jsonResponse(['user' => ['id' => $userId, 'name' => $name, 'role' => 'viewer'], 'csrfToken' => $_SESSION['csrf_token']]);

        case 'login':
            if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
                jsonResponse(['error' => 'Use POST to sign in.'], 405);
            }
            $input = json_decode((string)file_get_contents('php://input'), true) ?: [];
            $statement = $pdo->prepare('SELECT id,name,email,password_hash,role FROM users WHERE email=? AND active=1 LIMIT 1');
            $statement->execute([trim((string)($input['email'] ?? ''))]);
            $user = $statement->fetch();
            if (!$user || !password_verify((string)($input['password'] ?? ''), $user['password_hash'])) {
                jsonResponse(['error' => 'Email or password is incorrect.'], 401);
            }
            session_regenerate_id(true);
            $_SESSION['user_id'] = (int)$user['id'];
            $_SESSION['role'] = $user['role'];
            $_SESSION['user_name'] = $user['name'];
            $_SESSION['csrf_token'] = bin2hex(random_bytes(32));
            logActivity('sign_in');
            jsonResponse(['user' => ['id' => (int)$user['id'], 'name' => $user['name'], 'role' => $user['role']], 'csrfToken' => $_SESSION['csrf_token']]);

        case 'logout':
            if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
                jsonResponse(['error' => 'Use POST to sign out.'], 405);
            }
            if (!empty($_SESSION['user_id'])) {
                logActivity('sign_out');
            }
            $_SESSION = [];
            session_destroy();
            jsonResponse(['ok' => true]);

        case 'session':
            jsonResponse([
                'user' => empty($_SESSION['user_id']) ? null : ['id' => (int)$_SESSION['user_id'], 'name' => $_SESSION['user_name'], 'role' => $_SESSION['role']],
                'csrfToken' => $_SESSION['csrf_token'] ?? null,
            ]);

        case 'dashboard':
            $cache = $pdo->prepare("SELECT result_json FROM analytics_results WHERE metric_key='dashboard-v1' AND expires_at>NOW()");
            $cache->execute();
            $cached = $cache->fetchColumn();
            if ($cached !== false) {
                $decoded = json_decode((string)$cached, true);
                if (is_array($decoded)) {
                    jsonResponse($decoded);
                }
            }
            $stats = [
                'datasets' => (int)$pdo->query('SELECT COUNT(*) FROM datasets')->fetchColumn(),
                'observations' => (int)$pdo->query('SELECT COUNT(*) FROM weather_records')->fetchColumn(),
                'locations' => (int)$pdo->query('SELECT COUNT(*) FROM locations')->fetchColumn(),
                'stations' => (int)$pdo->query("SELECT COUNT(*) FROM weather_stations WHERE status='active'")->fetchColumn(),
            ];
            $metric = $pdo->query(
                "SELECT d.variable, AVG(r.measurement) average_value, SUM(r.measurement) total_value,
                        MAX(r.measurement) max_value, MIN(r.measurement) min_value
                 FROM weather_records r JOIN datasets d ON d.id=r.dataset_id
                 WHERE d.variable IN ('Temperature','Rainfall','Relative humidity')
                 GROUP BY d.variable"
            )->fetchAll();
            $values = [];
            foreach ($metric as $row) {
                $values[$row['variable']] = $row;
            }
            $stats['averageTemperature'] = round((float)($values['Temperature']['average_value'] ?? 0), 1);
            $stats['totalRainfall'] = round((float)($values['Rainfall']['total_value'] ?? 0), 0);
            $stats['averageHumidity'] = round((float)($values['Relative humidity']['average_value'] ?? 0), 1);
            $stats['highestTemperature'] = round((float)($values['Temperature']['max_value'] ?? 0), 1);
            $stats['lowestTemperature'] = round((float)($values['Temperature']['min_value'] ?? 0), 1);
            $monthly = $pdo->query(
                "SELECT MONTH(r.observed_at) month_number, AVG(r.measurement) temperature
                 FROM weather_records r JOIN datasets d ON d.id=r.dataset_id
                 WHERE d.variable='Temperature'
                 GROUP BY MONTH(r.observed_at) ORDER BY month_number"
            )->fetchAll();
            $stats['monthly'] = $monthly;
            $saveCache = $pdo->prepare(
                "INSERT INTO analytics_results (metric_key,result_json,calculated_at,expires_at)
                 VALUES ('dashboard-v1',?,NOW(),DATE_ADD(NOW(),INTERVAL 5 MINUTE))
                 ON DUPLICATE KEY UPDATE result_json=VALUES(result_json),calculated_at=NOW(),expires_at=VALUES(expires_at)"
            );
            $saveCache->execute([json_encode($stats, JSON_UNESCAPED_SLASHES)]);
            jsonResponse($stats);

        case 'datasets':
            $page = max(1, (int)($_GET['page'] ?? 1));
            $perPage = min(100, max(10, (int)($_GET['per_page'] ?? 20)));
            $where = [];
            $params = [];
            $search = trim((string)($_GET['q'] ?? ''));
            if ($search !== '') {
                $where[] = '(d.name LIKE ? OR d.variable LIKE ? OR l.name LIKE ?)';
                $like = '%' . $search . '%';
                array_push($params, $like, $like, $like);
            }
            foreach (['variable' => 'd.variable', 'location' => 'l.name'] as $key => $column) {
                $filter = trim((string)($_GET[$key] ?? ''));
                if ($filter !== '') {
                    $where[] = $column . '=?';
                    $params[] = $filter;
                }
            }
            $condition = $where ? ' WHERE ' . implode(' AND ', $where) : '';
            $count = $pdo->prepare('SELECT COUNT(*) FROM datasets d JOIN locations l ON l.id=d.location_id' . $condition);
            $count->execute($params);
            $total = (int)$count->fetchColumn();
            $query = $pdo->prepare(
                'SELECT d.id,d.name,d.variable,d.interval_name,d.description,l.name location,l.latitude,l.longitude
                 FROM datasets d JOIN locations l ON l.id=d.location_id' . $condition . '
                 ORDER BY d.id DESC LIMIT ' . $perPage . ' OFFSET ' . (($page - 1) * $perPage)
            );
            $query->execute($params);
            $items = $query->fetchAll();
            if ($items) {
                $ids = array_column($items, 'id');
                $marks = implode(',', array_fill(0, count($ids), '?'));
                $aggregate = $pdo->prepare(
                    "SELECT dataset_id,COUNT(*) observations,MIN(observed_at) first_observed,MAX(observed_at) last_observed
                     FROM weather_records WHERE dataset_id IN ({$marks}) GROUP BY dataset_id"
                );
                $aggregate->execute($ids);
                $byDataset = [];
                foreach ($aggregate->fetchAll() as $summary) {
                    $byDataset[$summary['dataset_id']] = $summary;
                }
                foreach ($items as &$item) {
                    $summary = $byDataset[$item['id']] ?? [];
                    $item['observations'] = (int)($summary['observations'] ?? 0);
                    $item['first_observed'] = $summary['first_observed'] ?? null;
                    $item['last_observed'] = $summary['last_observed'] ?? null;
                }
                unset($item);
            }
            jsonResponse(['items' => $items, 'total' => $total, 'page' => $page, 'perPage' => $perPage]);

        case 'filters':
            jsonResponse([
                'variables' => $pdo->query('SELECT DISTINCT variable FROM datasets ORDER BY variable')->fetchAll(PDO::FETCH_COLUMN),
                'locations' => $pdo->query('SELECT id,name,latitude,longitude FROM locations ORDER BY name')->fetchAll(),
            ]);

        case 'compare':
            $ids = array_values(array_unique(array_filter(array_map('intval', explode(',', (string)($_GET['ids'] ?? ''))), static fn(int $id): bool => $id > 0)));
            if (count($ids) < 2 || count($ids) > 5) {
                jsonResponse(['error' => 'Select between two and five datasets to compare.'], 422);
            }
            $marks = implode(',', array_fill(0, count($ids), '?'));
            $variables = $pdo->prepare("SELECT COUNT(DISTINCT variable) FROM datasets WHERE id IN ({$marks})");
            $variables->execute($ids);
            if ((int)$variables->fetchColumn() !== 1) {
                jsonResponse(['error' => 'Compare datasets with the same weather variable so their units are compatible.'], 422);
            }
            $query = $pdo->prepare(
                "SELECT d.id dataset_id,d.name,d.variable,DATE(r.observed_at) day,AVG(r.measurement) value
                 FROM datasets d JOIN weather_records r ON r.dataset_id=d.id
                 WHERE d.id IN ({$marks})
                   AND r.observed_at >= (SELECT DATE_SUB(MAX(r2.observed_at),INTERVAL 120 DAY) FROM weather_records r2 WHERE r2.dataset_id IN ({$marks}))
                 GROUP BY d.id,d.name,d.variable,DATE(r.observed_at)
                 ORDER BY day DESC LIMIT 600"
            );
            $query->execute(array_merge($ids, $ids));
            $rows = array_reverse($query->fetchAll());
            $series = [];
            foreach ($rows as $row) {
                $series[$row['dataset_id']]['name'] = $row['name'];
                $series[$row['dataset_id']]['variable'] = $row['variable'];
                $series[$row['dataset_id']]['points'][$row['day']] = (float)$row['value'];
            }
            jsonResponse(['series' => $series]);

        case 'trends':
            $variable = trim((string)($_GET['variable'] ?? 'Temperature'));
            $locationId = (int)($_GET['location_id'] ?? 0);
            $period = in_array($_GET['period'] ?? '', ['monthly', 'yearly'], true) ? (string)$_GET['period'] : 'daily';
            $format = $period === 'monthly' ? '%Y-%m' : ($period === 'yearly' ? '%Y' : '%Y-%m-%d');
            $aggregate = in_array($variable, ['Rainfall', 'Precipitation', 'Evaporation'], true) && $period !== 'daily' ? 'SUM' : 'AVG';
            $whereLocation = $locationId > 0 ? ' AND r.location_id=?' : '';
            $params = [$variable];
            if ($locationId > 0) {
                $params[] = $locationId;
            }
            $limit = $period === 'daily' ? 120 : 180;
            $query = $pdo->prepare(
                "SELECT DATE_FORMAT(r.observed_at,?) label,{$aggregate}(r.measurement) value
                 FROM weather_records r JOIN datasets d ON d.id=r.dataset_id
                 WHERE d.variable=?" . $whereLocation . "
                 GROUP BY label ORDER BY label DESC LIMIT {$limit}"
            );
            array_unshift($params, $format);
            $query->execute($params);
            $rows = array_reverse($query->fetchAll());
            jsonResponse(['labels' => array_column($rows, 'label'), 'values' => array_map('floatval', array_column($rows, 'value'))]);

        case 'map':
            $variable = trim((string)($_GET['variable'] ?? 'Temperature'));
            $locationId = (int)($_GET['location_id'] ?? 0);
            $query = $pdo->prepare(
                "SELECT l.id location_id,l.name,l.country,l.latitude,l.longitude,AVG(r.measurement) value,
                        MAX(r.observed_at) latest
                 FROM locations l
                 JOIN datasets d ON d.location_id=l.id AND d.variable=?
                 JOIN weather_records r ON r.dataset_id=d.id
                   AND r.observed_at=(SELECT MAX(r2.observed_at) FROM weather_records r2 WHERE r2.dataset_id=d.id)
                 WHERE (?=0 OR l.id=?)
                 GROUP BY l.id,l.name,l.country,l.latitude,l.longitude ORDER BY l.name"
            );
            $query->execute([$variable, $locationId, $locationId]);
            jsonResponse(['variable' => $variable, 'items' => $query->fetchAll()]);

        case 'forecast':
            $variable = trim((string)($_GET['variable'] ?? 'Temperature'));
            $locationId = (int)($_GET['location_id'] ?? 0);
            $period = ($_GET['period'] ?? 'daily') === 'monthly' ? 'monthly' : 'daily';
            $whereLocation = $locationId > 0 ? ' AND r.location_id=?' : '';
            $params = [$variable];
            if ($locationId > 0) {
                $params[] = $locationId;
            }
            $timeExpression = $period === 'monthly'
                ? "DATE_FORMAT(r.observed_at,'%Y-%m-01')"
                : 'DATE(r.observed_at)';
            $aggregate = $period === 'monthly' && in_array($variable, ['Rainfall', 'Precipitation', 'Evaporation'], true)
                ? 'SUM' : 'AVG';
            $limit = $period === 'monthly' ? 120 : 90;
            $query = $pdo->prepare(
                "SELECT {$timeExpression} day,{$aggregate}(r.measurement) value
                 FROM weather_records r JOIN datasets d ON d.id=r.dataset_id
                 WHERE d.variable=?" . $whereLocation . "
                 GROUP BY {$timeExpression} ORDER BY day DESC LIMIT {$limit}"
            );
            $query->execute($params);
            $history = array_reverse($query->fetchAll());
            if (count($history) < 3) {
                jsonResponse(['error' => 'At least three historical observations are required to forecast this selection.'], 422);
            }
            $values = array_map('floatval', array_column($history, 'value'));
            $n = count($values);
            $meanX = ($n - 1) / 2;
            $meanY = array_sum($values) / $n;
            $numerator = 0.0;
            $denominator = 0.0;
            foreach ($values as $i => $value) {
                $numerator += ($i - $meanX) * ($value - $meanY);
                $denominator += ($i - $meanX) ** 2;
            }
            $slope = $denominator === 0.0 ? 0.0 : $numerator / $denominator;
            $intercept = $meanY - $slope * $meanX;
            $squaredError = 0.0;
            foreach ($values as $i => $value) {
                $squaredError += ($value - ($intercept + $slope * $i)) ** 2;
            }
            $uncertainty = sqrt($squaredError / max(1, $n - 2));
            $forecast = [];
            $lastDate = new DateTimeImmutable((string)$history[$n - 1]['day']);
            $steps = $period === 'monthly' ? 12 : 14;
            for ($step = 1; $step <= $steps; $step++) {
                $estimate = $intercept + $slope * ($n - 1 + $step);
                $margin = max($uncertainty, 0.05) * (1 + 0.08 * $step);
                $dateModifier = $period === 'monthly' ? '+' . $step . ' months' : '+' . $step . ' days';
                $forecast[] = [
                    'day' => $lastDate->modify($dateModifier)->format('Y-m-d'),
                    'value' => round($estimate, 2),
                    'lower' => round($estimate - $margin, 2),
                    'upper' => round($estimate + $margin, 2),
                ];
            }
            $variation = sqrt(array_sum(array_map(static fn(float $v): float => ($v - $meanY) ** 2, $values)) / $n);
            $accuracy = $variation > 0 ? max(0, min(100, (1 - $uncertainty / $variation) * 100)) : 0;
            jsonResponse([
                'method' => 'Ordinary least-squares linear regression',
                'period' => $period,
                'horizon' => $steps,
                'disclaimer' => 'Estimates based on historical ' . $period . ' averages; uncertainty bands widen with forecast horizon. Not an official warning or operational forecast.',
                'accuracy' => round($accuracy, 1),
                'rmse' => round($uncertainty, 2),
                'history' => array_map(static fn(array $row): array => ['day' => $row['day'], 'value' => round((float)$row['value'], 2)], $history),
                'forecast' => $forecast,
            ]);

        case 'export':
            $datasetId = (int)($_GET['dataset_id'] ?? 0);
            $format = ($_GET['format'] ?? 'csv') === 'excel' ? 'excel' : 'csv';
            $query = $pdo->prepare(
                'SELECT d.id dataset_id,d.name dataset_name,d.variable,l.name location,l.latitude,l.longitude,
                        r.observed_at date_time,r.measurement,r.unit,ds.name data_source,r.quality_status
                 FROM weather_records r JOIN datasets d ON d.id=r.dataset_id
                 JOIN locations l ON l.id=r.location_id LEFT JOIN data_sources ds ON ds.id=r.data_source_id
                 WHERE (?=0 OR d.id=?) ORDER BY r.observed_at DESC LIMIT 50000'
            );
            $query->execute([$datasetId, $datasetId]);
            $rows = $query->fetchAll();
            $headers = ['dataset_id','dataset_name','variable','location','latitude','longitude','date_time','measurement','unit','data_source','quality_status'];
            if ($format === 'excel') {
                header('Content-Type: application/vnd.ms-excel; charset=utf-8');
                header('Content-Disposition: attachment; filename="weathercast-report.xls"');
                echo '<?xml version="1.0" encoding="UTF-8"?>' . "\n";
                echo '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Weather"><Table>';
                echo '<Row>';
                foreach ($headers as $header) {
                    echo '<Cell><Data ss:Type="String">' . htmlspecialchars($header, ENT_XML1, 'UTF-8') . '</Data></Cell>';
                }
                echo '</Row>';
                foreach ($rows as $row) {
                    echo '<Row>';
                    foreach ($headers as $header) {
                        $value = (string)($row[$header] ?? '');
                        echo '<Cell><Data ss:Type="' . (is_numeric($value) ? 'Number' : 'String') . '">' . htmlspecialchars($value, ENT_XML1, 'UTF-8') . '</Data></Cell>';
                    }
                    echo '</Row>';
                }
                echo '</Table></Worksheet></Workbook>';
            } else {
                header('Content-Type: text/csv; charset=utf-8');
                header('Content-Disposition: attachment; filename="weathercast-report.csv"');
                $output = fopen('php://output', 'w');
                fputcsv($output, $headers);
                foreach ($rows as $row) {
                    fputcsv($output, array_map(static fn(string $header) => $row[$header] ?? '', $headers));
                }
                fclose($output);
            }
            exit;

        case 'import':
            if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
                jsonResponse(['error' => 'Use POST to import a CSV file.'], 405);
            }
            requireWriteAccess();
            if (empty($_FILES['file']) || $_FILES['file']['error'] !== UPLOAD_ERR_OK) {
                jsonResponse(['error' => 'Select a readable CSV file to import.'], 422);
            }
            if ((int)$_FILES['file']['size'] > 20 * 1024 * 1024) {
                jsonResponse(['error' => 'The import file exceeds the 20 MB limit.'], 413);
            }
            $extension = strtolower(pathinfo((string)$_FILES['file']['name'], PATHINFO_EXTENSION));
            if (!in_array($extension, ['csv', 'xls', 'xlsx'], true)) {
                jsonResponse(['error' => 'Choose a CSV, .xlsx, or Excel SpreadsheetML .xls file.'], 422);
            }
            $stream = $extension === 'csv'
                ? fopen($_FILES['file']['tmp_name'], 'r')
                : excelXmlToCsvStream($_FILES['file']['tmp_name'], $extension);
            $headers = fgetcsv($stream);
            $required = ['variable','location','date_time','measurement','unit'];
            if ($headers) {
                $headers[0] = preg_replace('/^\xEF\xBB\xBF/', '', (string)$headers[0]);
            }
            if (!$headers || array_diff($required, $headers)) {
                fclose($stream);
                jsonResponse(['error' => 'CSV must contain: variable, location, date_time, measurement, unit.'], 422);
            }
            $map = array_flip($headers);
            $locations = $pdo->query('SELECT name,id FROM locations')->fetchAll(PDO::FETCH_KEY_PAIR);
            $sources = $pdo->query('SELECT name,id FROM data_sources')->fetchAll(PDO::FETCH_KEY_PAIR);
            $defaultSourceId = (int)($sources['WeatherCast Demonstration Archive'] ?? 0);
            $pdo->beginTransaction();
            $datasetStatement = $pdo->prepare(
                "INSERT INTO datasets (name,variable,location_id,interval_name,description) VALUES (?,?,?,'daily',?)
                 ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)"
            );
            $insertBatch = static function (array $batch) use ($pdo): void {
                if (!$batch) {
                    return;
                }
                $placeholders = implode(',', array_fill(0, count($batch), '(?,?,?,?,?,?,?)'));
                $insert = $pdo->prepare(
                    'INSERT INTO weather_records (dataset_id,location_id,observed_at,measurement,unit,data_source_id,quality_status)
                     VALUES ' . $placeholders . '
                     ON DUPLICATE KEY UPDATE measurement=VALUES(measurement),unit=VALUES(unit),quality_status=VALUES(quality_status)'
                );
                $insert->execute(array_merge(...$batch));
            };
            $imported = 0;
            $batch = [];
            while (($row = fgetcsv($stream)) !== false) {
                if (count($row) === 1 && trim((string)$row[0]) === '') {
                    continue;
                }
                if (count($row) !== count($headers)) {
                    throw new InvalidArgumentException('A CSV row has a different number of values than the header.');
                }
                $variable = cleanText((string)$row[$map['variable']], 100);
                $location = cleanText((string)$row[$map['location']], 150);
                if (!isset($locations[$location])) {
                    throw new InvalidArgumentException('Unknown location "' . $location . '". Add it in the locations table first.');
                }
                $locationId = (int)$locations[$location];
                $dateValue = trim((string)$row[$map['date_time']]);
                if (is_numeric($dateValue) && (float)$dateValue > 20000 && (float)$dateValue < 100000) {
                    $excelDays = (int)floor((float)$dateValue);
                    $seconds = (int)round(((float)$dateValue - $excelDays) * 86400);
                    $date = (new DateTimeImmutable('1899-12-30 00:00:00'))->modify('+' . $excelDays . ' days')->modify('+' . $seconds . ' seconds');
                } else {
                    $date = new DateTimeImmutable($dateValue);
                }
                $measurement = filter_var($row[$map['measurement']], FILTER_VALIDATE_FLOAT);
                if ($measurement === false || !is_finite((float)$measurement)) {
                    throw new InvalidArgumentException('A measurement is not a valid finite number.');
                }
                $unit = cleanText((string)$row[$map['unit']], 30);
                $datasetStatement->execute([$variable . ' — ' . $location . ' (daily)', $variable, $locationId, 'Imported weather observations.']);
                $datasetId = (int)$pdo->lastInsertId();
                $sourceName = isset($map['data_source']) ? trim((string)$row[$map['data_source']]) : '';
                if ($sourceName !== '' && !isset($sources[$sourceName])) {
                    throw new InvalidArgumentException('Unknown data source "' . $sourceName . '".');
                }
                $sourceId = $sources[$sourceName] ?? $defaultSourceId;
                $quality = isset($map['quality_status']) ? trim((string)$row[$map['quality_status']]) : '';
                if ($quality === '') {
                    $quality = 'pending';
                } elseif (!in_array($quality, ['verified','estimated','flagged','pending'], true)) {
                    throw new InvalidArgumentException('Quality status must be verified, estimated, flagged, or pending.');
                }
                $batch[] = [$datasetId, $locationId, $date->format('Y-m-d H:i:s'), $measurement, $unit, $sourceId ?: null, $quality];
                $imported++;
                if (count($batch) >= 300) {
                    $insertBatch($batch);
                    $batch = [];
                }
                if ($imported > 100000) {
                    throw new InvalidArgumentException('The import exceeds the 100,000 row limit.');
                }
            }
            $insertBatch($batch);
            fclose($stream);
            $pdo->commit();
            $pdo->exec("DELETE FROM analytics_results WHERE metric_key='dashboard-v1'");
            logActivity('csv_import', ['rows' => $imported, 'filename' => basename((string)$_FILES['file']['name'])]);
            jsonResponse(['ok' => true, 'imported' => $imported]);

        case 'update-dataset':
            if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
                jsonResponse(['error' => 'Use POST to update a dataset.'], 405);
            }
            requireWriteAccess();
            $input = json_decode((string)file_get_contents('php://input'), true) ?: [];
            $id = (int)($input['id'] ?? 0);
            $name = cleanText((string)($input['name'] ?? ''), 190);
            $description = trim((string)($input['description'] ?? ''));
            if (strlen($description) > 2000) {
                jsonResponse(['error' => 'The dataset description cannot exceed 2,000 characters.'], 422);
            }
            if ($id < 1) {
                jsonResponse(['error' => 'A valid dataset ID is required.'], 422);
            }
            $update = $pdo->prepare('UPDATE datasets SET name=?,description=? WHERE id=?');
            $update->execute([$name, $description, $id]);
            if ($update->rowCount() === 0 && !$pdo->query('SELECT id FROM datasets WHERE id=' . $id)->fetchColumn()) {
                jsonResponse(['error' => 'Dataset not found.'], 404);
            }
            logActivity('dataset_updated', ['dataset_id' => $id]);
            jsonResponse(['ok' => true]);

        case 'delete-dataset':
            if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
                jsonResponse(['error' => 'Use POST to delete a dataset.'], 405);
            }
            requireWriteAccess();
            $input = json_decode((string)file_get_contents('php://input'), true) ?: [];
            $id = filter_var($input['id'] ?? null, FILTER_VALIDATE_INT);
            if ($id === false || $id === null || $id < 1) {
                jsonResponse(['error' => 'A valid dataset ID is required.'], 422);
            }
            $delete = $pdo->prepare('DELETE FROM datasets WHERE id=?');
            $delete->execute([$id]);
            if ($delete->rowCount() === 0) {
                jsonResponse(['error' => 'Dataset not found.'], 404);
            }
            $pdo->exec("DELETE FROM analytics_results WHERE metric_key='dashboard-v1'");
            logActivity('dataset_deleted', ['dataset_id' => $id]);
            jsonResponse(['ok' => true]);

        case 'admin-management':
            requireAdmin();
            jsonResponse([
                'stations' => $pdo->query(
                    'SELECT s.id,s.station_code,s.name,s.status,s.installed_at,l.name location
                     FROM weather_stations s JOIN locations l ON l.id=s.location_id ORDER BY l.name,s.station_code LIMIT 200'
                )->fetchAll(),
                'locations' => $pdo->query('SELECT id,name,country,latitude,longitude FROM locations ORDER BY name LIMIT 200')->fetchAll(),
                'users' => $pdo->query('SELECT id,name,email,role,active,created_at FROM users ORDER BY id DESC LIMIT 100')->fetchAll(),
                'quality' => $pdo->query('SELECT quality_status,COUNT(*) observations FROM weather_records GROUP BY quality_status')->fetchAll(),
            ]);

        case 'create-location':
            if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
                jsonResponse(['error' => 'Use POST to create a location.'], 405);
            }
            requireWriteAccess();
            $input = json_decode((string)file_get_contents('php://input'), true) ?: [];
            $name = cleanText((string)($input['name'] ?? ''), 150);
            $country = cleanText((string)($input['country'] ?? ''), 100);
            $latitude = filter_var($input['latitude'] ?? null, FILTER_VALIDATE_FLOAT);
            $longitude = filter_var($input['longitude'] ?? null, FILTER_VALIDATE_FLOAT);
            $timezone = trim((string)($input['timezone'] ?? 'UTC'));
            if ($latitude === false || $longitude === false || !is_finite((float)$latitude) || !is_finite((float)$longitude)
                || $latitude < -90 || $latitude > 90 || $longitude < -180 || $longitude > 180) {
                jsonResponse(['error' => 'Enter valid coordinates (latitude −90 to 90, longitude −180 to 180).'], 422);
            }
            if (!in_array($timezone, DateTimeZone::listIdentifiers(), true) && $timezone !== 'UTC') {
                jsonResponse(['error' => 'Enter a recognized IANA time zone, such as America/Toronto.'], 422);
            }
            $exists = $pdo->prepare('SELECT id FROM locations WHERE name=? AND country=?');
            $exists->execute([$name, $country]);
            if ($exists->fetchColumn()) {
                jsonResponse(['error' => 'That location already exists.'], 409);
            }
            $insert = $pdo->prepare('INSERT INTO locations (name,country,latitude,longitude,timezone) VALUES (?,?,?,?,?)');
            $insert->execute([$name, $country, $latitude, $longitude, $timezone]);
            $locationId = (int)$pdo->lastInsertId();
            $pdo->exec("DELETE FROM analytics_results WHERE metric_key='dashboard-v1'");
            logActivity('location_created', ['location_id' => $locationId, 'name' => $name]);
            jsonResponse(['ok' => true, 'id' => $locationId]);

        case 'create-station':
            if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
                jsonResponse(['error' => 'Use POST to create a station.'], 405);
            }
            requireWriteAccess();
            $input = json_decode((string)file_get_contents('php://input'), true) ?: [];
            $locationId = (int)($input['location_id'] ?? 0);
            $code = cleanText((string)($input['station_code'] ?? ''), 60);
            $name = cleanText((string)($input['name'] ?? ''), 150);
            $location = $pdo->prepare('SELECT id FROM locations WHERE id=?');
            $location->execute([$locationId]);
            if (!$location->fetchColumn()) {
                jsonResponse(['error' => 'Choose an existing location for this station.'], 422);
            }
            $exists = $pdo->prepare('SELECT id FROM weather_stations WHERE station_code=?');
            $exists->execute([$code]);
            if ($exists->fetchColumn()) {
                jsonResponse(['error' => 'That station code is already in use.'], 409);
            }
            $insert = $pdo->prepare('INSERT INTO weather_stations (location_id,station_code,name,status,installed_at) VALUES (?,?,?,"active",CURDATE())');
            $insert->execute([$locationId, $code, $name]);
            $stationId = (int)$pdo->lastInsertId();
            $pdo->exec("DELETE FROM analytics_results WHERE metric_key='dashboard-v1'");
            logActivity('station_created', ['station_id' => $stationId, 'station_code' => $code]);
            jsonResponse(['ok' => true, 'id' => $stationId]);

        case 'set-station-status':
            if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
                jsonResponse(['error' => 'Use POST to update a station.'], 405);
            }
            requireWriteAccess();
            $input = json_decode((string)file_get_contents('php://input'), true) ?: [];
            $id = (int)($input['id'] ?? 0);
            $status = (string)($input['status'] ?? '');
            if ($id < 1 || !in_array($status, ['active','maintenance','inactive'], true)) {
                jsonResponse(['error' => 'Choose a valid station and status.'], 422);
            }
            $update = $pdo->prepare('UPDATE weather_stations SET status=? WHERE id=?');
            $update->execute([$status, $id]);
            if ($update->rowCount() === 0) {
                $exists = $pdo->prepare('SELECT id FROM weather_stations WHERE id=?');
                $exists->execute([$id]);
                if (!$exists->fetchColumn()) {
                    jsonResponse(['error' => 'Station not found.'], 404);
                }
            }
            $pdo->exec("DELETE FROM analytics_results WHERE metric_key='dashboard-v1'");
            logActivity('station_status_changed', ['station_id' => $id, 'status' => $status]);
            jsonResponse(['ok' => true]);

        case 'create-user':
            if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
                jsonResponse(['error' => 'Use POST to create an account.'], 405);
            }
            requireWriteAccess();
            $input = json_decode((string)file_get_contents('php://input'), true) ?: [];
            $name = cleanText((string)($input['name'] ?? ''), 120);
            $email = strtolower(trim((string)($input['email'] ?? '')));
            $password = (string)($input['password'] ?? '');
            $role = (string)($input['role'] ?? 'viewer');
            if (!filter_var($email, FILTER_VALIDATE_EMAIL) || strlen($email) > 190) {
                jsonResponse(['error' => 'Enter a valid email address.'], 422);
            }
            if (strlen($password) < 12) {
                jsonResponse(['error' => 'Passwords must be at least 12 characters.'], 422);
            }
            if (!in_array($role, ['admin','analyst','viewer'], true)) {
                jsonResponse(['error' => 'Choose a valid account role.'], 422);
            }
            $exists = $pdo->prepare('SELECT id FROM users WHERE email=?');
            $exists->execute([$email]);
            if ($exists->fetchColumn()) {
                jsonResponse(['error' => 'An account with that email already exists.'], 409);
            }
            $insert = $pdo->prepare('INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)');
            $insert->execute([$name, $email, password_hash($password, PASSWORD_DEFAULT), $role]);
            $userId = (int)$pdo->lastInsertId();
            logActivity('user_created', ['user_id' => $userId, 'role' => $role]);
            jsonResponse(['ok' => true, 'id' => $userId]);

        case 'set-user-status':
            if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
                jsonResponse(['error' => 'Use POST to update an account.'], 405);
            }
            requireWriteAccess();
            $input = json_decode((string)file_get_contents('php://input'), true) ?: [];
            $id = (int)($input['id'] ?? 0);
            $active = filter_var($input['active'] ?? null, FILTER_VALIDATE_BOOLEAN, FILTER_NULL_ON_FAILURE);
            if ($id < 1 || $active === null) {
                jsonResponse(['error' => 'Choose a valid account and active status.'], 422);
            }
            if ($id === (int)$_SESSION['user_id'] && !$active) {
                jsonResponse(['error' => 'You cannot deactivate your own administrator account.'], 422);
            }
            $update = $pdo->prepare('UPDATE users SET active=? WHERE id=?');
            $update->execute([$active ? 1 : 0, $id]);
            if ($update->rowCount() === 0) {
                $exists = $pdo->prepare('SELECT id FROM users WHERE id=?');
                $exists->execute([$id]);
                if (!$exists->fetchColumn()) {
                    jsonResponse(['error' => 'Account not found.'], 404);
                }
            }
            logActivity('user_status_changed', ['user_id' => $id, 'active' => $active]);
            jsonResponse(['ok' => true]);

        case 'activity':
            requireAdmin();
            $rows = $pdo->query(
                'SELECT a.id,a.action,a.details,a.ip_address,a.created_at,u.name user_name
                 FROM activity_logs a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 100'
            )->fetchAll();
            jsonResponse(['items' => $rows]);

        default:
            jsonResponse(['error' => 'Unknown API action.'], 404);
    }
} catch (InvalidArgumentException $error) {
    if ($pdo instanceof PDO && $pdo->inTransaction()) {
        $pdo->rollBack();
    }
    jsonResponse(['error' => $error->getMessage()], 422);
} catch (Throwable $error) {
    if ($pdo instanceof PDO && $pdo->inTransaction()) {
        $pdo->rollBack();
    }
    error_log('WeatherCast API error: ' . $error->getMessage());
    jsonResponse(['error' => 'The request could not be completed. Check the server configuration and try again.'], 500);
}
