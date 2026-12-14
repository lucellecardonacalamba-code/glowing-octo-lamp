<?php
declare(strict_types=1);

require_once __DIR__ . '/config.php';

$pdo = db();
$pdo->beginTransaction();
try {
    $admin = $pdo->prepare(
        "INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,'admin')
         ON DUPLICATE KEY UPDATE name=VALUES(name)"
    );
    $admin->execute(['WeatherCast Administrator', 'admin@weathercast.local', password_hash('WeatherCast!2026', PASSWORD_DEFAULT)]);

    $sources = $pdo->prepare(
        'INSERT INTO data_sources (name,organization,description) VALUES (?,?,?)
         ON DUPLICATE KEY UPDATE organization=VALUES(organization)'
    );
    $sources->execute(['WeatherCast Demonstration Archive', 'WeatherCast Pro', 'Deterministic synthetic observations for demonstration and testing.']);
    $sourceId = (int)$pdo->lastInsertId();
    if ($sourceId === 0) {
        $sourceId = (int)$pdo->query("SELECT id FROM data_sources WHERE name='WeatherCast Demonstration Archive'")->fetchColumn();
    }

    $places = [
        ['Toronto', 'Canada', 43.6532, -79.3832, 'America/Toronto'],
        ['Vancouver', 'Canada', 49.2827, -123.1207, 'America/Vancouver'],
        ['Montreal', 'Canada', 45.5019, -73.5674, 'America/Toronto'],
        ['Calgary', 'Canada', 51.0447, -114.0719, 'America/Edmonton'],
        ['Ottawa', 'Canada', 45.4215, -75.6972, 'America/Toronto'],
        ['Halifax', 'Canada', 44.6488, -63.5752, 'America/Halifax'],
    ];
    $locationInsert = $pdo->prepare(
        'INSERT INTO locations (name,country,latitude,longitude,timezone) VALUES (?,?,?,?,?)
         ON DUPLICATE KEY UPDATE latitude=VALUES(latitude),longitude=VALUES(longitude),timezone=VALUES(timezone)'
    );
    $stationInsert = $pdo->prepare(
        "INSERT INTO weather_stations (location_id,station_code,name,status,installed_at) VALUES (?,?,?,'active','2018-01-01')
         ON DUPLICATE KEY UPDATE name=VALUES(name)"
    );
    $locationRows = [];
    foreach ($places as $place) {
        $locationInsert->execute($place);
        $locationId = (int)$pdo->query('SELECT id FROM locations WHERE name=' . $pdo->quote($place[0]) . ' AND country=' . $pdo->quote($place[1]))->fetchColumn();
        $locationRows[] = [$locationId, $place];
        $stationInsert->execute([$locationId, strtoupper(substr($place[0], 0, 3)) . '-001', $place[0] . ' Climate Station']);
    }

    $variables = [
        'Temperature' => ['°C', -25, 30], 'Maximum temperature' => ['°C', -18, 38],
        'Minimum temperature' => ['°C', -32, 22], 'Average temperature' => ['°C', -25, 30],
        'Rainfall' => ['mm', 0, 32], 'Precipitation' => ['mm', 0, 38],
        'Relative humidity' => ['%', 25, 100], 'Wind speed' => ['km/h', 0, 75],
        'Wind direction' => ['°', 0, 359], 'Atmospheric pressure' => ['hPa', 970, 1045],
        'Cloud coverage' => ['%', 0, 100], 'Solar radiation' => ['W/m²', 0, 950],
        'UV index' => ['index', 0, 11], 'Dew point' => ['°C', -30, 22],
        'Heat index' => ['°C', -20, 45], 'Visibility' => ['km', 0.2, 30],
        'Evaporation' => ['mm', 0, 9], 'Soil moisture' => ['%', 8, 75],
        'Surface temperature' => ['°C', -30, 48], 'Historical climate records' => ['°C', -30, 35],
    ];
    $datasetInsert = $pdo->prepare(
        "INSERT INTO datasets (name,variable,location_id,interval_name,description) VALUES (?,?,?,'daily',?)
         ON DUPLICATE KEY UPDATE name=VALUES(name),description=VALUES(description)"
    );
    $insertBatch = static function (array $batch) use ($pdo): int {
        if (!$batch) {
            return 0;
        }
        $placeholders = implode(',', array_fill(0, count($batch), '(?,?,?,?,?,?,?)'));
        $insert = $pdo->prepare(
            'INSERT IGNORE INTO weather_records
             (dataset_id,location_id,observed_at,measurement,unit,data_source_id,quality_status)
             VALUES ' . $placeholders
        );
        $insert->execute(array_merge(...$batch));
        return $insert->rowCount();
    };
    $datasetCount = 0;
    $recordCount = 0;
    $climateInsert = $pdo->prepare(
        'INSERT INTO climate_records (location_id,period_start,period_end,variable,mean_value,min_value,max_value,unit,source_id)
         VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE mean_value=VALUES(mean_value),min_value=VALUES(min_value),max_value=VALUES(max_value)'
    );

    foreach ($locationRows as $placeIndex => [$locationId, $place]) {
        foreach ($variables as $variable => [$unit, $minimum, $maximum]) {
            $datasetInsert->execute([$variable . ' — ' . $place[0] . ' (daily)', $variable, $locationId, 'Daily ' . strtolower($variable) . ' observations for ' . $place[0] . '.']);
            $datasetId = (int)$pdo->query('SELECT id FROM datasets WHERE variable=' . $pdo->quote($variable) . ' AND location_id=' . $locationId . " AND interval_name='daily'")->fetchColumn();
            $datasetCount++;
            $monthlyValues = [];
            $batch = [];
            $start = new DateTimeImmutable('2016-01-01');
            $lastDay = new DateTimeImmutable('2025-12-31');
            $days = (int)$start->diff($lastDay)->days + 1;
            for ($day = 0; $day < $days; $day++) {
                $date = $start->modify('+' . $day . ' days');
                $season = sin(((($day % 365) - 100) / 365) * 2 * M_PI);
                $noise = sin(($day * 17 + $placeIndex * 13 + $datasetCount) * 0.71) * 0.18
                    + cos(($day * 7 + $datasetCount) * 0.29) * 0.12;
                $baseTemperature = 8 + 14 * $season - ($placeIndex === 3 ? 5 : 0) + ($placeIndex === 1 ? 2 : 0);
                switch ($variable) {
                    case 'Temperature':
                    case 'Average temperature':
                        $value = $baseTemperature + $noise * 8; break;
                    case 'Maximum temperature':
                        $value = $baseTemperature + 5 + $noise * 9; break;
                    case 'Minimum temperature':
                        $value = $baseTemperature - 6 + $noise * 7; break;
                    case 'Rainfall':
                    case 'Precipitation':
                        $value = max(0, 2.2 + 3.8 * sin($day * 0.31 + $placeIndex) + $noise * 12); break;
                    case 'Relative humidity':
                        $value = max(25, min(100, 68 - 13 * $season + $noise * 35)); break;
                    case 'Wind speed':
                        $value = max(0, 17 + 9 * sin($day * 0.11 + $placeIndex) + $noise * 30); break;
                    case 'Wind direction':
                        $value = (int)(($day * 19 + $placeIndex * 47 + abs($noise) * 360) % 360); break;
                    case 'Atmospheric pressure':
                        $value = 1013 + 9 * sin($day * 0.08 + $placeIndex) + $noise * 12; break;
                    case 'Cloud coverage':
                        $value = max(0, min(100, 52 + 27 * sin($day * 0.15 + $placeIndex) + $noise * 24)); break;
                    case 'Solar radiation':
                        $value = max(0, 430 + 320 * $season + $noise * 400); break;
                    case 'UV index':
                        $value = max(0, min(11, 3.2 + 4.5 * $season + $noise * 5)); break;
                    case 'Dew point':
                        $value = $baseTemperature - 5 + $noise * 7; break;
                    case 'Heat index':
                        $value = $baseTemperature + 1.5 + $noise * 8; break;
                    case 'Visibility':
                        $value = max(0.2, min(30, 21 + $noise * 18)); break;
                    case 'Evaporation':
                        $value = max(0, 2.5 + 2.2 * $season + $noise * 4); break;
                    case 'Soil moisture':
                        $value = max(8, min(75, 43 - 12 * $season + $noise * 22)); break;
                    case 'Surface temperature':
                        $value = $baseTemperature + 7 + $noise * 13; break;
                    default:
                        $value = $baseTemperature + $noise * 7;
                }
                $value = max((float)$minimum, min((float)$maximum, $value));
                $quality = ($day % 97 === 0) ? 'estimated' : 'verified';
                $batch[] = [$datasetId, $locationId, $date->format('Y-m-d 12:00:00'), round($value, 2), $unit, $sourceId, $quality];
                if (count($batch) >= 300) {
                    $recordCount += $insertBatch($batch);
                    $batch = [];
                }
                if ($variable === 'Temperature') {
                    $monthlyValues[$date->format('Y-m')][] = $value;
                }
            }
            $recordCount += $insertBatch($batch);
            if ($variable === 'Temperature') {
                foreach ($monthlyValues as $month => $monthValues) {
                    $begin = new DateTimeImmutable($month . '-01');
                    $end = $begin->modify('last day of this month');
                    $climateInsert->execute([
                        $locationId, $begin->format('Y-m-d'), $end->format('Y-m-d'),
                        'Temperature', round(array_sum($monthValues) / count($monthValues), 2),
                        round(min($monthValues), 2), round(max($monthValues), 2), '°C', $sourceId,
                    ]);
                }
            }
        }
    }
    $pdo->exec("DELETE FROM analytics_results WHERE metric_key='dashboard-v1'");
    $pdo->commit();
    echo "Seed complete: {$datasetCount} datasets, {$recordCount} observations, " . count($places) . " locations, 6 stations, 10 years of history.\n";
} catch (Throwable $error) {
    $pdo->rollBack();
    http_response_code(500);
    echo 'Seeding failed: ' . htmlspecialchars($error->getMessage(), ENT_QUOTES, 'UTF-8');
}
