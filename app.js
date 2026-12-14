(() => {
  'use strict';

  const api = 'api.php';
  const charts = {};
  const state = { page: 1, perPage: 20, total: 0, searchTimer: null, csrfToken: null, user: null, map: null, mapLayer: null, heatLayer: null, selectedDatasets: new Set(), selectedVariable: null };
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => Array.from(document.querySelectorAll(selector));
  const palette = ['#4a7be8', '#edae4d', '#47b989', '#9876e8', '#e77979', '#42a9be', '#dd79b2', '#7b91a8'];

  async function request(action, options = {}) {
    const separator = action.indexOf('&');
    const name = separator < 0 ? action : action.slice(0, separator);
    const query = separator < 0 ? '' : action.slice(separator + 1);
    const suffix = query ? `&${query}` : '';
    const response = await fetch(`${api}?action=${encodeURIComponent(name)}${suffix}`, options);
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      if (!response.ok) throw new Error(`Request failed (${response.status}).`);
      return response;
    }
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || `Request failed (${response.status}).`);
    return body;
  }

  function showToast(message) {
    $('#toastMessage').textContent = message;
    bootstrap.Toast.getOrCreateInstance($('#appToast'), { delay: 3500 }).show();
  }

  function showError(element, error) {
    element.textContent = error.message || 'An unexpected error occurred.';
  }

  function fmt(value) {
    return new Intl.NumberFormat('en-CA').format(Number(value) || 0);
  }

  function chartOptions(yTitle = '') {
    return {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { intersect: false, mode: 'index' },
      plugins: {
        legend: { display: false },
        tooltip: { backgroundColor: '#19253c', padding: 10, titleFont: { family: 'DM Sans', size: 10 }, bodyFont: { family: 'DM Sans', size: 10 }, cornerRadius: 6 }
      },
      scales: {
        x: { grid: { display: false }, border: { display: false }, ticks: { color: '#9aa5b5', maxTicksLimit: 9, font: { family: 'DM Sans', size: 8 } } },
        y: { border: { display: false }, grid: { color: '#eff2f7', drawTicks: false }, ticks: { color: '#9aa5b5', padding: 8, font: { family: 'DM Sans', size: 8 } }, title: { display: !!yTitle, text: yTitle, color: '#9aa5b5', font: { family: 'DM Sans', size: 8 } } }
      }
    };
  }

  function lineDataset(label, values, color, options = {}) {
    return {
      label, data: values, borderColor: color, backgroundColor: options.fill ? `${color}18` : color,
      borderWidth: options.dashed ? 2 : 2.2, pointRadius: options.points ? 2 : 0,
      pointHoverRadius: 4, tension: .32, fill: !!options.fill, spanGaps: true,
      borderDash: options.dashed ? [6, 4] : undefined
    };
  }

  function renderChart(id, config) {
    const canvas = $(`#${id}`);
    if (!canvas) return;
    if (charts[id]) charts[id].destroy();
    charts[id] = new Chart(canvas, config);
  }

  async function loadDashboard() {
    try {
      const stats = await request('dashboard');
      $('#statDatasets').textContent = fmt(stats.datasets);
      $('#navDatasetCount').textContent = fmt(stats.datasets);
      $('#statObservations').textContent = fmt(stats.observations);
      $('#statLocations').textContent = fmt(stats.locations);
      $('#statStations').textContent = fmt(stats.stations);
      $('#statTemperature').textContent = Number(stats.averageTemperature).toFixed(1);
      $('#statHigh').textContent = Number(stats.highestTemperature).toFixed(1);
      $('#statLow').textContent = Number(stats.lowestTemperature).toFixed(1);
      $('#climateMean').textContent = Number(stats.averageTemperature).toFixed(1);
      $('#climateRain').textContent = fmt(stats.totalRainfall);
      $('#climateHumidity').textContent = Number(stats.averageHumidity).toFixed(1);
      $('#climateRange').textContent = (Number(stats.highestTemperature) - Number(stats.lowestTemperature)).toFixed(1);

      const period = $('#temperaturePeriod').value;
      const [temperature, rainfall, humidity, wind] = await Promise.all([
        request(`trends&variable=Temperature&period=${period}`),
        request('trends&variable=Rainfall&period=monthly'),
        request('trends&variable=Relative%20humidity&period=monthly'),
        request('trends&variable=Wind%20speed&period=monthly')
      ]);
      renderChart('temperatureChart', {
        type: 'line', data: { labels: temperature.labels, datasets: [lineDataset('Mean temperature', temperature.values, '#4a7be8', { fill: true })] },
        options: chartOptions('°C')
      });

      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const temperatureMonthly = stats.monthly;
      const monthTemp = months.map((_, i) => {
        const row = temperatureMonthly.find((item) => Number(item.month_number) === i + 1);
        return row ? Number(row.temperature) : null;
      });
      const monthAverage = (series, monthIndex) => {
        const values = series.labels.reduce((found, label, index) => {
          if (Number(label.slice(-2)) === monthIndex + 1) found.push(series.values[index]);
          return found;
        }, []);
        return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
      };
      const monthlyRain = months.map((_, i) => monthAverage(rainfall, i));
      renderChart('climateChart', {
        type: 'bar',
        data: { labels: months, datasets: [
          { label: 'Temperature', data: monthTemp, backgroundColor: '#4a7be8cc', borderRadius: 3, yAxisID: 'y' },
          { label: 'Rainfall', data: monthlyRain, backgroundColor: '#efb454b8', borderRadius: 3, yAxisID: 'y1' }
        ] },
        options: {
          ...chartOptions(),
          scales: {
            x: { grid: { display: false }, border: { display: false }, ticks: { color: '#9aa5b5', font: { size: 8 } } },
            y: { position: 'left', border: { display: false }, grid: { color: '#eff2f7' }, ticks: { color: '#9aa5b5', font: { size: 8 } } },
            y1: { position: 'right', border: { display: false }, grid: { display: false }, ticks: { color: '#9aa5b5', font: { size: 8 } } }
          }
        }
      });

      const labels = months;
      const humidityValues = months.map((_, i) => monthAverage(humidity, i));
      const windValues = months.map((_, i) => monthAverage(wind, i));
      renderChart('conditionsChart', {
        type: 'line',
        data: { labels, datasets: [
          lineDataset('Humidity', humidityValues, '#47b989', { fill: true }),
          lineDataset('Wind speed', windValues, '#9876e8')
        ] },
        options: {
          ...chartOptions(),
          scales: {
            x: chartOptions().scales.x,
            y: { ...chartOptions().scales.y, min: 0, max: 100, title: { display: true, text: '% RH / km/h', color: '#9aa5b5', font: { size: 8 } } }
          }
        }
      });
      const locations = await request('map&variable=Temperature');
      renderStationPreview(locations.items);
    } catch (error) {
      showToast(error.message);
    }
  }

  function renderStationPreview(items) {
    $('#stationList').innerHTML = items.slice(0, 5).map((item) => `
      <div class="station-row">
        <span class="station-marker"><i class="fa-solid fa-location-dot"></i></span>
        <div><div class="station-name">${escapeHtml(item.name)}</div><div class="station-meta">${escapeHtml(item.latest.slice(0, 10))} · ${Number(item.latitude).toFixed(2)}, ${Number(item.longitude).toFixed(2)}</div></div>
        <span class="station-value">${Number(item.value).toFixed(1)} °C</span>
      </div>`).join('') || '<div class="loading-state">No station observations are available.</div>';
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }

  async function loadFilters() {
    try {
      const filters = await request('filters');
      const variables = filters.variables;
      const orderedVariables = ['Temperature', ...variables.filter((variable) => variable !== 'Temperature')];
      const variableOptions = orderedVariables.map((variable) => `<option value="${escapeHtml(variable)}">${escapeHtml(variable)}</option>`).join('');
      $('#variableFilter').insertAdjacentHTML('beforeend', variableOptions);
      $('#mapVariable').innerHTML = variableOptions;
      $('#forecastVariable').innerHTML = variableOptions;
      $('#annualVariable').innerHTML = variableOptions;
      populateLocationFilters(filters.locations);
      return filters;
    } catch (error) {
      showToast(error.message);
      return { variables: [], locations: [] };
    }
  }

  function populateLocationFilters(locations) {
    const filterSelects = [
      ['#locationFilter', 'All locations'],
      ['#mapLocation', 'All locations'],
      ['#forecastLocation', 'All locations']
    ];
    const options = locations.map((location) => `<option value="${location.id}">${escapeHtml(location.name)}</option>`).join('');
    for (const [selector, label] of filterSelects) {
      const select = $(selector);
      const previous = select.value;
      select.innerHTML = `<option value="">${label}</option>${options}`;
      if (locations.some((location) => String(location.id) === previous)) select.value = previous;
    }
    const stationLocation = $('#stationLocation');
    if (stationLocation) {
      const previous = stationLocation.value;
      stationLocation.innerHTML = `<option value="">Select a location</option>${options}`;
      if (locations.some((location) => String(location.id) === previous)) stationLocation.value = previous;
    }
  }

  async function loadDatasets() {
    const params = new URLSearchParams({ page: state.page, per_page: state.perPage, q: $('#datasetSearch').value, variable: $('#variableFilter').value, location: $('#locationFilter').value });
    try {
      const result = await request(`datasets&${params.toString()}`);
      state.total = result.total;
      $('#datasetCount').textContent = `${fmt(result.total)} datasets`;
      $('#pageInfo').textContent = result.total ? `Showing ${(state.page - 1) * state.perPage + 1}–${Math.min(state.page * state.perPage, result.total)} of ${fmt(result.total)}` : 'No datasets found';
      $('#prevPage').disabled = state.page <= 1;
      $('#nextPage').disabled = state.page * state.perPage >= result.total;
      const rendered = result.items.map((row) => `
        <tr>
          <td><input class="form-check-input compare-check" type="checkbox" value="${row.id}" data-variable="${escapeHtml(row.variable)}" aria-label="Select ${escapeHtml(row.name)} for comparison" ${state.selectedDatasets.has(Number(row.id)) ? 'checked' : ''}></td>
          <td><div class="dataset-name">${escapeHtml(row.name)}</div><div class="dataset-id">DS-${String(row.id).padStart(4, '0')} · ${escapeHtml(row.interval_name)}</div></td>
          <td><span class="variable-chip">${escapeHtml(row.variable)}</span></td>
          <td>${escapeHtml(row.location)}<div class="dataset-id">${Number(row.latitude).toFixed(2)}, ${Number(row.longitude).toFixed(2)}</div></td>
          <td class="record-count">${fmt(row.observations)}</td>
          <td>${row.first_observed ? `${escapeHtml(row.first_observed.slice(0, 10))} — ${escapeHtml(row.last_observed.slice(0, 10))}` : '—'}</td>
          <td><button class="table-action" title="Export dataset" data-export-id="${row.id}"><i class="fa-solid fa-download"></i></button><button class="table-action admin-only" title="Edit metadata" data-edit-id="${row.id}" data-edit-name="${escapeHtml(row.name)}"><i class="fa-regular fa-pen-to-square"></i></button><button class="table-action admin-only" title="Delete dataset" data-delete-id="${row.id}" data-delete-name="${escapeHtml(row.name)}"><i class="fa-regular fa-trash-can"></i></button></td>
        </tr>`).join('');
      $('#datasetRows').innerHTML = rendered || '<tr><td colspan="7" class="loading-state">No datasets match your filters.</td></tr>';
      updateCompareControls();
      $$('.admin-only').forEach((el) => { el.hidden = !state.user || state.user.role !== 'admin'; });
    } catch (error) {
      $('#datasetRows').innerHTML = `<tr><td colspan="7" class="loading-state">${escapeHtml(error.message)}</td></tr>`;
    }
  }

  function initMap() {
    if (state.map) {
      setTimeout(() => state.map.invalidateSize(), 100);
      return;
    }
    state.map = L.map('weatherMap', { scrollWheelZoom: false }).setView([48.4, -93.5], 3);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(state.map);
    state.mapLayer = L.layerGroup().addTo(state.map);
    setTimeout(() => state.map.invalidateSize(), 100);
  }

  async function loadMap() {
    initMap();
    const variable = $('#mapVariable').value || 'Temperature';
    const locationId = $('#mapLocation').value || '';
    try {
      const result = await request(`map&variable=${encodeURIComponent(variable)}&location_id=${encodeURIComponent(locationId)}`);
      state.mapLayer.clearLayers();
      if (state.heatLayer) {
        state.map.removeLayer(state.heatLayer);
        state.heatLayer = null;
      }
      const unit = unitFor(variable);
      $('#mapReadingSubtitle').textContent = `${variable} · latest available`;
      if (!result.items.length) {
        $('#mapReadingList').innerHTML = '<div class="loading-state">No readings for this selection.</div>';
        return;
      }
      const values = result.items.map((item) => Number(item.value));
      const low = Math.min(...values), high = Math.max(...values);
      if ($('#heatmapToggle').checked) {
        if (typeof L.heatLayer !== 'function') {
          showToast('Heat layer library is unavailable. Check your internet connection.');
        } else {
          const points = result.items.map((item, index) => [
            Number(item.latitude), Number(item.longitude),
            high === low ? .65 : .25 + ((values[index] - low) / (high - low)) * .75
          ]);
          state.heatLayer = L.heatLayer(points, {
            radius: 34, blur: 22, maxZoom: 8, minOpacity: .3,
            gradient: { .2: '#4778e8', .5: '#f0bd58', .9: '#e46e58' }
          }).addTo(state.map);
        }
      }
      result.items.forEach((item) => {
        const value = Number(item.value);
        const ratio = high === low ? .5 : (value - low) / (high - low);
        const color = ratio > .67 ? '#e78162' : ratio > .34 ? '#edae4d' : '#4a7be8';
        const marker = L.circleMarker([Number(item.latitude), Number(item.longitude)], { radius: 8 + ratio * 5, color: '#fff', weight: 2, fillColor: color, fillOpacity: .88 });
        marker.bindPopup(`<b>${escapeHtml(item.name)}</b><br>${escapeHtml(variable)}: ${value.toFixed(2)} ${escapeHtml(unit)}<br>Updated: ${escapeHtml(item.latest)}`);
        marker.addTo(state.mapLayer);
      });
      if (!locationId && result.items.length > 1) {
        state.map.fitBounds(result.items.map((item) => [Number(item.latitude), Number(item.longitude)]), { padding: [40, 40] });
      } else {
        state.map.setView([Number(result.items[0].latitude), Number(result.items[0].longitude)], 6);
      }
      $('#mapReadingList').innerHTML = result.items.map((item) => `
        <div class="map-reading-row">
          <span class="station-marker"><i class="fa-solid fa-location-dot"></i></span>
          <div><b>${escapeHtml(item.name)}</b><small>${escapeHtml(item.latest.slice(0, 10))}</small></div>
          <strong>${Number(item.value).toFixed(1)} ${escapeHtml(unit)}</strong>
        </div>`).join('');
    } catch (error) {
      showToast(error.message);
    }
  }

  function unitFor(variable) {
    if (/temperature|dew point|heat index/i.test(variable)) return '°C';
    if (/rainfall|precipitation|evaporation/i.test(variable)) return 'mm';
    if (/humidity|coverage|moisture/i.test(variable)) return '%';
    if (/wind speed/i.test(variable)) return 'km/h';
    if (/pressure/i.test(variable)) return 'hPa';
    if (/radiation/i.test(variable)) return 'W/m²';
    if (/visibility/i.test(variable)) return 'km';
    if (/direction/i.test(variable)) return '°';
    return '';
  }

  function updateCompareControls() {
    $('#compareCount').textContent = String(state.selectedDatasets.size);
    $('#compareSelected').disabled = state.selectedDatasets.size < 2;
    $$('.compare-check').forEach((checkbox) => {
      checkbox.disabled = !checkbox.checked && (state.selectedDatasets.size >= 5 || (state.selectedVariable && checkbox.dataset.variable !== state.selectedVariable));
    });
  }

  async function compareDatasets() {
    const ids = [...state.selectedDatasets];
    if (ids.length < 2 || ids.length > 5) return;
    try {
      const result = await request(`compare&ids=${encodeURIComponent(ids.join(','))}`);
      const series = Object.values(result.series);
      if (series.length < 2) throw new Error('The selected datasets have no overlapping observations in the comparison window.');
      const labels = [...new Set(series.flatMap((item) => Object.keys(item.points)))].sort();
      const datasets = series.map((item, index) => lineDataset(
        item.name, labels.map((label) => item.points[label] ?? null), palette[index % palette.length], { points: true }
      ));
      renderChart('compareChart', { type: 'line', data: { labels, datasets }, options: chartOptions(unitFor(series[0].variable)) });
      $('#comparePanel').hidden = false;
      $('#comparePanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (error) {
      showToast(error.message);
    }
  }

  async function runForecast() {
    const variable = $('#forecastVariable').value || 'Temperature';
    const location = $('#forecastLocation').value || '';
    const period = $('#forecastPeriod').value || 'daily';
    $('#forecastModelLabel').textContent = 'Calculating regression from historical observations…';
    try {
      const result = await request(`forecast&variable=${encodeURIComponent(variable)}&location_id=${encodeURIComponent(location)}&period=${period}`);
      const labels = [...result.history.map((item) => item.day), ...result.forecast.map((item) => item.day)];
      const history = [...result.history.map((item) => item.value), ...Array(result.forecast.length).fill(null)];
      const estimated = [...Array(Math.max(0, result.history.length - 1)).fill(null), result.history[result.history.length - 1].value, ...result.forecast.map((item) => item.value)];
      const lower = [...Array(result.history.length).fill(null), ...result.forecast.map((item) => item.lower)];
      const upper = [...Array(result.history.length).fill(null), ...result.forecast.map((item) => item.upper)];
      renderChart('forecastChart', {
        type: 'line',
        data: { labels, datasets: [
          { ...lineDataset('Uncertainty range', upper, '#9876e8', { fill: false }), pointRadius: 0, borderWidth: 0, fill: '+1', backgroundColor: '#9876e81b' },
          { ...lineDataset('Lower bound', lower, '#9876e8'), pointRadius: 0, borderWidth: 0 },
          lineDataset('Historical values', history, '#4a7be8', { fill: true }),
          lineDataset('Estimated values', estimated, '#9876e8', { dashed: true })
        ] },
        options: chartOptions(unitFor(variable))
      });
      $('#forecastModelLabel').textContent = `${result.method} · ${result.history.length} historical ${period === 'monthly' ? 'months' : 'days'} · ${variable}`;
      $('#forecastAccuracy').textContent = `Model fit ${result.accuracy}%`;
      $('#forecastRmse').innerHTML = `${result.rmse}<small> RMSE</small>`;
      $('#forecastHorizonLabel').textContent = `${result.horizon}-${period === 'monthly' ? 'month' : 'day'} horizon`;
      $('#forecastDisclaimer').textContent = result.disclaimer;
    } catch (error) {
      $('#forecastModelLabel').textContent = 'The model could not produce an estimate for this selection.';
      showToast(error.message);
    }
  }

  async function loadClimate() {
    try {
      const variable = $('#annualVariable').value || 'Temperature';
      const [annual, temp, rain] = await Promise.all([
        request(`trends&variable=${encodeURIComponent(variable)}&period=yearly`),
        request('trends&variable=Temperature&period=daily'),
        request('trends&variable=Rainfall&period=daily')
      ]);
      renderChart('annualChart', {
        type: 'line', data: { labels: annual.labels, datasets: [lineDataset(variable, annual.values, '#4a7be8', { fill: true, points: true })] },
        options: chartOptions(unitFor(variable))
      });
      const rainMonthly = await request('trends&variable=Rainfall&period=monthly');
      renderChart('rainChart', {
        type: 'bar', data: { labels: rainMonthly.labels, datasets: [{ label: 'Rainfall', data: rainMonthly.values, backgroundColor: '#efb454c9', borderRadius: 3 }] },
        options: chartOptions('mm')
      });
      const dateValues = new Map(rain.labels.map((label, index) => [label, rain.values[index]]));
      const paired = temp.labels.map((label, index) => ({ x: temp.values[index], y: dateValues.get(label) })).filter((point) => point.y !== undefined);
      renderChart('correlationChart', {
        type: 'scatter',
        data: { datasets: [{ label: 'Daily network observation', data: paired, backgroundColor: '#4a7be8a8', pointRadius: 3, pointHoverRadius: 5 }] },
        options: {
          ...chartOptions(),
          scales: {
            x: { ...chartOptions().scales.x, title: { display: true, text: 'Mean temperature (°C)', color: '#9aa5b5', font: { size: 8 } } },
            y: { ...chartOptions().scales.y, title: { display: true, text: 'Rainfall (mm)', color: '#9aa5b5', font: { size: 8 } } }
          }
        }
      });
    } catch (error) {
      showToast(error.message);
    }
  }

  async function loadAdmin() {
    if (!state.user || state.user.role !== 'admin') {
      $('#adminLocked').hidden = false;
      $('#adminContent').hidden = true;
      return;
    }
    $('#adminLocked').hidden = true;
    $('#adminContent').hidden = false;
    try {
      const [stats, activity, management] = await Promise.all([request('dashboard'), request('activity'), request('admin-management')]);
      $('#adminDatasetTotal').textContent = fmt(stats.datasets);
      $('#adminRecordTotal').textContent = fmt(stats.observations);
      $('#adminStationTotal').textContent = fmt(stats.stations);
      populateLocationFilters(management.locations);
      const qualityNames = { verified: 'Verified', estimated: 'Estimated', flagged: 'Flagged', pending: 'Pending' };
      $('#qualitySummary').innerHTML = ['verified','estimated','flagged','pending'].map((status) => {
        const row = management.quality.find((item) => item.quality_status === status);
        return `<div class="quality-chip ${status}"><b>${fmt(row ? row.observations : 0)}</b><span>${qualityNames[status]}</span></div>`;
      }).join('');
      $('#stationRows').innerHTML = management.stations.length ? management.stations.map((station) => `
        <tr><td><b>${escapeHtml(station.name)}</b><small>${escapeHtml(station.station_code)}</small></td><td>${escapeHtml(station.location)}</td>
        <td><select class="form-select station-status" data-station-id="${station.id}" aria-label="Status for ${escapeHtml(station.name)}">${['active','maintenance','inactive'].map((status) => `<option value="${status}" ${status === station.status ? 'selected' : ''}>${status}</option>`).join('')}</select></td></tr>`).join('') : '<tr><td colspan="3" class="loading-state">No weather stations registered.</td></tr>';
      $('#locationRows').innerHTML = management.locations.length ? management.locations.map((location) => `
        <tr><td><b>${escapeHtml(location.name)}</b></td><td>${escapeHtml(location.country)}</td><td>${Number(location.latitude).toFixed(3)}, ${Number(location.longitude).toFixed(3)}</td></tr>`).join('') : '<tr><td colspan="3" class="loading-state">No locations registered.</td></tr>';
      $('#userRows').innerHTML = management.users.length ? management.users.map((user) => {
        const self = Number(user.id) === Number((state.user || {}).id);
        return `<tr><td><b>${escapeHtml(user.name)}</b><small>${escapeHtml(user.email)}</small></td><td>${escapeHtml(user.role)}</td><td><button class="user-status-button ${Number(user.active) ? 'enabled' : 'disabled'}" data-user-id="${user.id}" data-user-active="${Number(user.active) ? '1' : '0'}" ${self ? 'disabled title="Current account"' : ''}>${self ? 'Current' : (Number(user.active) ? 'Active' : 'Suspended')}</button></td></tr>`;
      }).join('') : '<tr><td colspan="3" class="loading-state">No user accounts.</td></tr>';
      $('#activityList').innerHTML = activity.items.length ? activity.items.map((item) => `
        <div class="activity-row"><span class="activity-icon"><i class="fa-solid fa-bolt"></i></span><div><b>${escapeHtml(item.user_name || 'System')} · ${escapeHtml(item.action.replaceAll('_', ' '))}</b><small>${escapeHtml(item.created_at)}${item.details ? ` · ${escapeHtml(item.details)}` : ''}</small></div></div>`).join('') : '<div class="loading-state">No recent activity.</div>';
    } catch (error) {
      $('#activityList').innerHTML = `<div class="loading-state">${escapeHtml(error.message)}</div>`;
    }
  }

  async function refreshSession() {
    try {
      const result = await request('session');
      state.user = result.user;
      state.csrfToken = result.csrfToken;
      const admin = !!state.user && state.user.role === 'admin';
      const loggedIn = !!state.user;
      $('#profileName').textContent = loggedIn ? state.user.name : 'Guest analyst';
      $('#profileRole').textContent = loggedIn ? ({ admin: 'Administrator', analyst: 'Analyst', viewer: 'Viewer' })[state.user.role] || 'Signed in' : 'Read-only access';
      $('#signInButton').hidden = admin;
      $('#authActionLabel').textContent = loggedIn ? 'Sign out' : 'Sign in';
      $('#signInButton i').className = loggedIn ? 'fa-solid fa-arrow-right-from-bracket' : 'fa-solid fa-arrow-right-to-bracket';
      $$('.admin-only').forEach((el) => { el.hidden = !admin; });
      return admin;
    } catch (error) {
      showToast(error.message);
      return false;
    }
  }

  async function openView(name) {
    $$('.view-section').forEach((section) => section.classList.toggle('active', section.id === `view-${name}`));
    $$('.nav-link').forEach((link) => link.classList.toggle('active', link.dataset.viewLink === name));
    $('#pageBreadcrumb').textContent = ({ dashboard: 'Overview', datasets: 'Datasets', map: 'Weather map', forecast: 'Forecast lab', climate: 'Climate trends', reports: 'Reports', admin: 'Administrator' })[name] || name;
    $('#sidebar').classList.remove('open');
    if (name === 'datasets') loadDatasets();
    if (name === 'map') loadMap();
    if (name === 'forecast') runForecast();
    if (name === 'climate') loadClimate();
    if (name === 'admin') loadAdmin();
  }

  function downloadExport(format = 'csv', datasetId = '') {
    const params = new URLSearchParams({ action: 'export', format });
    if (datasetId) params.set('dataset_id', datasetId);
    window.location.href = `${api}?${params.toString()}`;
  }

  function setupEvents(filters) {
    $$('[data-view-link]').forEach((element) => element.addEventListener('click', (event) => {
      event.preventDefault();
      openView(element.dataset.viewLink);
    }));
    $('#mobileMenu').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
    $('#temperaturePeriod').addEventListener('change', loadDashboard);
    $('#datasetSearch').addEventListener('input', () => {
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(() => { state.page = 1; clearDatasetSelection(); loadDatasets(); }, 280);
    });
    $('#variableFilter').addEventListener('change', () => { state.page = 1; clearDatasetSelection(); loadDatasets(); });
    $('#locationFilter').addEventListener('change', () => { state.page = 1; clearDatasetSelection(); loadDatasets(); });
    $('#prevPage').addEventListener('click', () => { if (state.page > 1) { state.page--; loadDatasets(); } });
    $('#nextPage').addEventListener('click', () => { if (state.page * state.perPage < state.total) { state.page++; loadDatasets(); } });
    $('#datasetRows').addEventListener('change', (event) => {
      const checkbox = event.target.closest('.compare-check');
      if (!checkbox) return;
      if (checkbox.checked) {
        if (state.selectedVariable && checkbox.dataset.variable !== state.selectedVariable) {
          checkbox.checked = false;
          showToast('Compare datasets with the same weather variable. Filter the library to choose a different variable.');
          return;
        }
        state.selectedVariable = checkbox.dataset.variable;
        state.selectedDatasets.add(Number(checkbox.value));
      } else {
        state.selectedDatasets.delete(Number(checkbox.value));
        if (state.selectedDatasets.size === 0) state.selectedVariable = null;
      }
      updateCompareControls();
    });
    $('#compareSelected').addEventListener('click', compareDatasets);
    $('#closeCompare').addEventListener('click', () => { $('#comparePanel').hidden = true; });
    $('#mapVariable').addEventListener('change', loadMap);
    $('#mapLocation').addEventListener('change', loadMap);
    $('#heatmapToggle').addEventListener('change', loadMap);
    $('#forecastVariable').addEventListener('change', runForecast);
    $('#forecastLocation').addEventListener('change', runForecast);
    $('#forecastPeriod').addEventListener('change', runForecast);
    $('#runForecast').addEventListener('click', runForecast);
    $('#annualVariable').addEventListener('change', loadClimate);
    $('#exportAll').addEventListener('click', () => downloadExport('csv'));
    $$('[data-export]').forEach((button) => button.addEventListener('click', () => downloadExport(button.dataset.export)));
    $('#printReport').addEventListener('click', () => window.print());
    $('#signInButton').addEventListener('click', () => {
      if (state.user) signOutCurrent();
      else bootstrap.Modal.getOrCreateInstance($('#loginModal')).show();
    });
    $('#adminSignIn').addEventListener('click', () => bootstrap.Modal.getOrCreateInstance($('#loginModal')).show());
    $('#profileButton').addEventListener('click', () => {
      if (state.user && state.user.role === 'admin') openView('admin');
      else if (state.user) signOutCurrent();
      else bootstrap.Modal.getOrCreateInstance($('#loginModal')).show();
    });
    $('#openImport').addEventListener('click', () => bootstrap.Modal.getOrCreateInstance($('#importModal')).show());
    $('#adminImport').addEventListener('click', () => bootstrap.Modal.getOrCreateInstance($('#importModal')).show());
    $('#adminBrowse').addEventListener('click', () => openView('datasets'));
    $('#locationForm').addEventListener('submit', (event) => submitAdminForm(event, 'create-location', '#locationError'));
    $('#stationForm').addEventListener('submit', (event) => submitAdminForm(event, 'create-station', '#stationError'));
    $('#userForm').addEventListener('submit', (event) => submitAdminForm(event, 'create-user', '#userError'));
    $('#stationRows').addEventListener('change', async (event) => {
      const select = event.target.closest('.station-status');
      if (!select) return;
      try {
        await postAdmin('set-station-status', { id: Number(select.dataset.stationId), status: select.value });
        showToast('Station status updated.');
        await loadAdmin();
      } catch (error) {
        showToast(error.message);
        await loadAdmin();
      }
    });
    $('#userRows').addEventListener('click', async (event) => {
      const button = event.target.closest('[data-user-id]');
      if (!button || button.disabled) return;
      try {
        await postAdmin('set-user-status', { id: Number(button.dataset.userId), active: button.dataset.userActive !== '1' });
        showToast('Account status updated.');
        await loadAdmin();
      } catch (error) { showToast(error.message); }
    });
    $('#signOutButton').addEventListener('click', signOutCurrent);
    $('#loginForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      $('#loginError').textContent = '';
      const form = new FormData(event.currentTarget);
      try {
        const result = await request('login', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: form.get('email'), password: form.get('password') })
        });
        state.user = result.user; state.csrfToken = result.csrfToken;
        await refreshSession();
        bootstrap.Modal.getInstance($('#loginModal')).hide();
        if ($('#view-admin').classList.contains('active')) loadAdmin();
        showToast('Signed in.');
      } catch (error) { showError($('#loginError'), error); }
    });
    $('#showRegister').addEventListener('click', () => {
      $('#loginPanel').hidden = true;
      $('#registerPanel').hidden = false;
      $('#registerError').textContent = '';
    });
    $('#showLogin').addEventListener('click', () => {
      $('#registerPanel').hidden = true;
      $('#loginPanel').hidden = false;
      $('#loginError').textContent = '';
    });
    $('#loginModal').addEventListener('hidden.bs.modal', () => {
      $('#registerPanel').hidden = true;
      $('#loginPanel').hidden = false;
      $('#registerForm').reset();
      $('#registerError').textContent = '';
    });
    $('#registerForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      $('#registerError').textContent = '';
      const form = event.currentTarget;
      const values = Object.fromEntries(new FormData(form).entries());
      try {
        const result = await request('register', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(values)
        });
        state.user = result.user;
        state.csrfToken = result.csrfToken;
        await refreshSession();
        form.reset();
        bootstrap.Modal.getInstance($('#loginModal')).hide();
        showToast('Viewer account created and signed in.');
      } catch (error) { showError($('#registerError'), error); }
    });
    $('#importForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      $('#importError').textContent = '';
      const formElement = event.currentTarget;
      const form = new FormData(formElement);
      try {
        const result = await request('import', { method: 'POST', headers: { 'X-CSRF-Token': state.csrfToken || '' }, body: form });
        bootstrap.Modal.getInstance($('#importModal')).hide();
        formElement.reset();
        showToast(`Import complete: ${fmt(result.imported)} rows processed.`);
        await Promise.all([loadDashboard(), loadDatasets(), loadAdmin()]);
      } catch (error) { showError($('#importError'), error); }
    });
    $('#datasetRows').addEventListener('click', async (event) => {
      const exportButton = event.target.closest('[data-export-id]');
      if (exportButton) { downloadExport('csv', exportButton.dataset.exportId); return; }
      const deleteButton = event.target.closest('[data-delete-id]');
      if (deleteButton) {
        if (!state.user || state.user.role !== 'admin') return;
        if (!window.confirm(`Delete "${deleteButton.dataset.deleteName}" and all of its observations? This cannot be undone.`)) return;
        try {
          await postAdmin('delete-dataset', { id: Number(deleteButton.dataset.deleteId) });
          clearDatasetSelection();
          await Promise.all([loadDatasets(), loadDashboard()]);
          showToast('Dataset and its observations deleted.');
        } catch (error) { showToast(error.message); }
        return;
      }
      const editButton = event.target.closest('[data-edit-id]');
      if (!editButton || !state.user) return;
      const result = await request(`datasets&page=1&per_page=1&q=${encodeURIComponent(editButton.dataset.editName)}`);
      const dataset = result.items.find((item) => String(item.id) === editButton.dataset.editId);
      if (!dataset) { showToast('Dataset details could not be loaded.'); return; }
      const form = $('#editForm');
      form.elements.id.value = dataset.id;
      form.elements.name.value = dataset.name;
      form.elements.description.value = dataset.description || '';
      $('#editError').textContent = '';
      bootstrap.Modal.getOrCreateInstance($('#editModal')).show();
    });
    $('#editForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      try {
        await request('update-dataset', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrfToken || '' },
          body: JSON.stringify({ id: form.get('id'), name: form.get('name'), description: form.get('description') })
        });
        bootstrap.Modal.getInstance($('#editModal')).hide();
        await loadDatasets();
        showToast('Dataset details updated.');
      } catch (error) { showError($('#editError'), error); }
    });
    $('#themeToggle').addEventListener('click', () => {
      document.body.classList.toggle('dark-mode');
      localStorage.setItem('weathercast-theme', document.body.classList.contains('dark-mode') ? 'dark' : 'light');
      $('#themeToggle i').className = document.body.classList.contains('dark-mode') ? 'fa-regular fa-sun' : 'fa-regular fa-moon';
    });
  }

  async function signOutCurrent() {
    try {
      await request('logout', { method: 'POST' });
      state.user = null;
      state.csrfToken = null;
      await refreshSession();
      await loadAdmin();
      showToast('You have signed out.');
    } catch (error) {
      showToast(error.message);
    }
  }

  function clearDatasetSelection() {
    state.selectedDatasets.clear();
    state.selectedVariable = null;
    $('#comparePanel').hidden = true;
    updateCompareControls();
  }

  async function postAdmin(action, payload) {
    return request(action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrfToken || '' },
      body: JSON.stringify(payload)
    });
  }

  async function submitAdminForm(event, action, errorSelector) {
    event.preventDefault();
    const form = event.currentTarget;
    const errorElement = $(errorSelector);
    errorElement.textContent = '';
    const payload = Object.fromEntries(new FormData(form).entries());
    try {
      await postAdmin(action, payload);
      form.reset();
      showToast('Administrator changes saved.');
      await loadAdmin();
    } catch (error) {
      errorElement.textContent = error.message;
    }
  }

  async function start() {
    const now = new Date();
    $('#todayLabel').textContent = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: 'short', day: 'numeric' }).format(now);
    if (localStorage.getItem('weathercast-theme') === 'dark') {
      document.body.classList.add('dark-mode');
      $('#themeToggle i').className = 'fa-regular fa-sun';
    }
    const filters = await loadFilters();
    setupEvents(filters);
    await refreshSession();
    await loadDashboard();
  }

  start();
})();
