CREATE DATABASE IF NOT EXISTS weathercast_pro
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE weathercast_pro;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  email VARCHAR(190) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('admin','analyst','viewer') NOT NULL DEFAULT 'viewer',
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS locations (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  country VARCHAR(100) NOT NULL,
  latitude DECIMAL(9,6) NOT NULL,
  longitude DECIMAL(9,6) NOT NULL,
  timezone VARCHAR(80) NOT NULL DEFAULT 'UTC',
  UNIQUE KEY uq_location (name, country),
  KEY idx_location_coords (latitude, longitude)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS data_sources (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(150) NOT NULL UNIQUE,
  organization VARCHAR(150) NULL,
  description TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS datasets (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(190) NOT NULL,
  variable VARCHAR(100) NOT NULL,
  location_id BIGINT UNSIGNED NOT NULL,
  interval_name VARCHAR(50) NOT NULL DEFAULT 'daily',
  description TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_dataset (variable, location_id, interval_name),
  KEY idx_dataset_variable (variable),
  CONSTRAINT fk_dataset_location FOREIGN KEY (location_id) REFERENCES locations(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS weather_stations (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  location_id BIGINT UNSIGNED NOT NULL,
  station_code VARCHAR(60) NOT NULL UNIQUE,
  name VARCHAR(150) NOT NULL,
  status ENUM('active','maintenance','inactive') NOT NULL DEFAULT 'active',
  installed_at DATE NULL,
  KEY idx_station_location (location_id),
  CONSTRAINT fk_station_location FOREIGN KEY (location_id) REFERENCES locations(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS weather_records (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  dataset_id BIGINT UNSIGNED NOT NULL,
  location_id BIGINT UNSIGNED NOT NULL,
  observed_at DATETIME NOT NULL,
  measurement DECIMAL(12,4) NOT NULL,
  unit VARCHAR(30) NOT NULL,
  data_source_id BIGINT UNSIGNED NULL,
  quality_status ENUM('verified','estimated','flagged','pending') NOT NULL DEFAULT 'verified',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_dataset_observation (dataset_id, observed_at),
  KEY idx_weather_time (observed_at),
  KEY idx_weather_location_time (location_id, observed_at),
  KEY idx_weather_dataset_time (dataset_id, observed_at),
  KEY idx_weather_quality (quality_status),
  CONSTRAINT fk_record_dataset FOREIGN KEY (dataset_id) REFERENCES datasets(id) ON DELETE CASCADE,
  CONSTRAINT fk_record_location FOREIGN KEY (location_id) REFERENCES locations(id),
  CONSTRAINT fk_record_source FOREIGN KEY (data_source_id) REFERENCES data_sources(id) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS climate_records (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  location_id BIGINT UNSIGNED NOT NULL,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  variable VARCHAR(100) NOT NULL,
  mean_value DECIMAL(12,4) NOT NULL,
  min_value DECIMAL(12,4) NULL,
  max_value DECIMAL(12,4) NULL,
  unit VARCHAR(30) NOT NULL,
  source_id BIGINT UNSIGNED NULL,
  UNIQUE KEY uq_climate_period (location_id, period_start, variable),
  KEY idx_climate_variable_period (variable, period_start),
  CONSTRAINT fk_climate_location FOREIGN KEY (location_id) REFERENCES locations(id),
  CONSTRAINT fk_climate_source FOREIGN KEY (source_id) REFERENCES data_sources(id) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS predictions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  location_id BIGINT UNSIGNED NOT NULL,
  variable VARCHAR(100) NOT NULL,
  forecast_for DATE NOT NULL,
  predicted_value DECIMAL(12,4) NOT NULL,
  lower_bound DECIMAL(12,4) NOT NULL,
  upper_bound DECIMAL(12,4) NOT NULL,
  model_name VARCHAR(100) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_prediction_lookup (location_id, variable, forecast_for),
  CONSTRAINT fk_prediction_location FOREIGN KEY (location_id) REFERENCES locations(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS analytics_results (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  metric_key VARCHAR(120) NOT NULL UNIQUE,
  result_json JSON NOT NULL,
  calculated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NULL,
  KEY idx_analytics_expiry (expires_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS activity_logs (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NULL,
  action VARCHAR(120) NOT NULL,
  details JSON NULL,
  ip_address VARCHAR(45) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_activity_created (created_at),
  CONSTRAINT fk_activity_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;
