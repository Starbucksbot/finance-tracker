// Draws the Overview charts. Data arrives as JSON in each canvas's data-chart attribute
// (the CSP forbids inline scripts, so nothing is embedded in the page itself).

(() => {
  'use strict';

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const animation = reduceMotion ? false : { duration: 450, easing: 'easeOutQuart' };

  function donut(canvas, d) {
    return new Chart(canvas, {
      type: 'doughnut',
      data: {
        labels: d.labels,
        datasets: [{ data: d.values, backgroundColor: d.colors, borderColor: '#1e1e1e', borderWidth: 3 }],
      },
      options: {
        cutout: '68%',
        maintainAspectRatio: false,
        animation,
        plugins: { legend: { display: false }, tooltip: { enabled: false } },
        events: [],
      },
    });
  }

  function bars(canvas, d) {
    const chart = new Chart(canvas, {
      type: 'bar',
      data: {
        labels: d.labels,
        datasets: [{
          data: d.values.map((c) => c / 100),
          borderRadius: 4,
          backgroundColor: d.values.map((_, i) => (i === d.current ? '#7F77DD' : '#3a3860')),
        }],
      },
      options: {
        maintainAspectRatio: false,
        animation,
        plugins: { legend: { display: false }, tooltip: { enabled: false } },
        scales: {
          x: {
            grid: { display: false },
            border: { display: false },
            ticks: {
              color: '#9a9a9a',
              font: { size: 11 },
              maxRotation: 0,
              autoSkip: false,
              callback: (_v, i) => (i % 2 === (d.labels.length - 1) % 2 ? d.labels[i] : ''),
            },
          },
          y: { display: false, beginAtZero: true },
        },
      },
    });

    // Tap a bar (or anywhere in its column) → that month.
    canvas.addEventListener('click', (e) => {
      const hit = chart.getElementsAtEventForMode(e, 'index', { intersect: false }, true)[0];
      if (hit && d.months[hit.index]) window.location.href = `/?month=${d.months[hit.index]}`;
    });
    return chart;
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (typeof Chart === 'undefined') return;
    Chart.defaults.font.family = 'system-ui, -apple-system, sans-serif';
    for (const canvas of document.querySelectorAll('canvas[data-chart]')) {
      let spec;
      try {
        spec = JSON.parse(canvas.getAttribute('data-chart'));
      } catch {
        continue;
      }
      if (spec.type === 'donut') donut(canvas, spec.data);
      else if (spec.type === 'bars') bars(canvas, spec.data);
    }
  });
})();
