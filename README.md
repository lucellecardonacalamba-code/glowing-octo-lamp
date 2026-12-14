# WeatherCast Pro

A PHP 8 / MySQL climate-data dashboard for XAMPP. The demonstration archive is synthetic and reproducible; it is not an operational weather service.

## XAMPP installation

1. Copy this folder into `C:\xampp\htdocs\Weather-Climate` (or use it in place).
2. Start **Apache** and **MySQL** in the XAMPP Control Panel.
3. Open phpMyAdmin at `http://localhost/phpmyadmin`, import `schema.sql`, and confirm the `weathercast_pro` database was created.
4. From PowerShell, seed the sample archive:

   ```powershell
   C:\xampp\php\php.exe "C:\xampp\htdocs\Weather-Climate\seed.php"
   ```

   The seed creates 120 distinct daily datasets (20 variables × 6 locations), 10 years of daily observations (about 438,000 records), monthly climate summaries, six stations, a data source, and a demo administrator. It can be rerun safely; existing dataset/date measurements are not duplicated.
5. Visit `http://localhost/Weather-Climate/`.

The database connection defaults are in `config.php` (`weathercast_pro`, `root`, blank password), which match a typical local XAMPP install. Update them if your MySQL credentials differ. The admin demo account is `admin@weathercast.local` / `WeatherCast!2026`; change the password hash/account before exposing this app beyond a trusted local environment.

## Features

- Database-backed summary metrics and monthly, annual, and daily trend charts.
- Searchable, filterable, server-paginated dataset catalog; same-variable comparison of up to five datasets, dataset CSV export, and administrator create/read/update/delete workflows. Deleting a dataset also deletes its observations.
- Leaflet/OpenStreetMap station map, variable and location filters, and latest observation details.
- Daily and monthly archive time-series linear regression (14-day and 12-month horizons) with historical comparison, residual-based uncertainty bands, and a fit score. Estimates are explicitly not official forecasts.
- Climate trend, rainfall, humidity, annual profile, and temperature/rainfall comparison views.
- CSV import with validation, transactional upserts, and 300-row bulk inserts; Excel `.xlsx` (first worksheet) and Excel SpreadsheetML `.xls` imports are also accepted when PHP Zip/XML extensions are enabled.
- CSV and Excel-compatible SpreadsheetML exports; print dashboard/climate views or save them to PDF through the browser print dialog.
- Session-based registration and sign-in/out, password hashing, CSRF-protected administrator writes, role-based access, account creation and suspension, location and station management, quality-status monitoring, activity log, responsive layout, and persistent light/dark theme. Public registration creates viewer-only accounts.
- Indexed relational schema for users, datasets, locations, observations, climate summaries, predictions, stations, analytics cache entries, data sources, and activity.

## Required technology coverage

| Requirement | Implementation |
| --- | --- |
| Front end | HTML5 in `index.php`, CSS3 in `style.css`, and ES6 JavaScript in `app.js`. |
| Responsive design | Bootstrap 5 plus CSS media queries. |
| Back end | PHP 8 endpoints in `api.php`. |
| Database | MySQL schema and relational indexes in `schema.sql`. |
| CRUD | Datasets can be created through imports, read in the catalog, updated by administrators, and deleted with their observations. |
| API integration | JSON API actions in `api.php`; Leaflet/OpenStreetMap map and tiles are integrated in the dashboard. |
| Authentication | Registration, login, logout, and PHP session management; self-registered accounts receive the viewer role. |
| Security | Password hashing, prepared SQL statements, validation, admin access checks, session ID regeneration, and CSRF tokens for administrator writes. |
| User interface | Responsive navigation, interactive charts/map, forms, search, filters, and exports. |
| Deployment | No public host/domain is configured. See the deployment checklist below; actual hosting remains to be set up. |
| Documentation | This README includes setup, feature, import, deployment, and quick-use instructions. |

## Quick user guide

1. Follow the XAMPP installation steps above and open the local site.
2. Browse Overview, Datasets, Weather map, Climate trends, and Reports without signing in.
3. Use **Sign in → Create a viewer account** for a personal read-only account. Viewer accounts cannot access administrator tools.
4. Administrators can use the seeded demo account locally, then open Administrator to import data, manage stations/locations/accounts, edit dataset details, or delete datasets. Dataset deletion permanently removes its observations.
5. To export observations, use Reports or the export button in the dataset catalog. Use the browser print dialog to save reports as PDF.

## Imports and limits

The import template is `sample_weather.csv`. Required headers are `variable`, `location`, `date_time`, `measurement`, and `unit`. Optional headers are `data_source` and `quality_status`. Locations and named data sources must already exist. Unknown variables create a daily dataset for the matching location. Duplicate dataset/date observations are updated. Imports are limited to 20 MB and 100,000 rows per request.

For imports larger than PHP's default upload limits, update the active `php.ini` and restart Apache:

```ini
upload_max_filesize = 20M
post_max_size = 22M
max_execution_time = 180
```

`.xlsx` import reads the first worksheet; it requires `ZipArchive` and PHP's XML extensions. If `ZipArchive` is disabled in XAMPP, enable `extension=zip` in `C:\xampp\php\php.ini` and restart Apache. SpreadsheetML `.xls` files (including this app's Excel export) are supported without a third-party library. PDF is produced by the browser's print-to-PDF workflow; no server PDF package is required.

## Deployment

The checked-in configuration is for a local XAMPP installation; no public host, domain, or cloud deployment is configured by this project. For a hosted deployment:

1. Provision PHP 8 with PDO MySQL, MySQL, Apache (or an equivalent PHP web server), and the XML/Zip extensions if `.xlsx` import is required.
2. Create the database and import `schema.sql`; configure production database credentials outside the web root and update `config.php` to load them from the host's environment.
3. Configure the web root to this application, enable HTTPS, and point a domain or subdomain at the host.
4. Do not expose the seeded demo administrator credentials. Change or remove the demo account, use a unique strong administrator password, and restrict database/network access before launch.
5. Verify registration, login/logout, admin-only writes, imports, exports, and backups on the hosted instance.

The CDN-based interface libraries and OpenStreetMap tiles require outbound internet access. This deployment checklist is not itself a hosted deployment.

## Notes

- The archive contains deterministic synthetic data for 2016–2025 across six Canadian locations. It exists to exercise pagination, indexing, charting, mapping, imports, and statistical workflows; it must not be presented as observed meteorological evidence.
- Bootstrap, Chart.js, Leaflet, Font Awesome, fonts, and OpenStreetMap tiles are loaded from their public CDNs, so those interface assets need an internet connection.
- Dashboard summary metrics are cached for five minutes and invalidated after bulk imports; `analytics_results` also supports additional analytics caches.
