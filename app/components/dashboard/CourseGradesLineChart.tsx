'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { BarChart3, LineChart } from 'lucide-react';
import type { Course, ExamResult } from '@/app/types';
import { formatGrade } from '@/app/lib/grade-router';

export type CourseAverageBar = {
  key: string;
  code: string;
  name: string;
  color: string;
  average: number | null;
  count: number;
};

interface CourseGradesLineChartProps {
  courses: Course[];
  grades: ExamResult[];
  courseAverages?: CourseAverageBar[];
  target?: number;
  selectedCourseKey?: string;
  onSelectCourseKey?: (key: string) => void;
  hideFilters?: boolean;
}

type ChartPoint = {
  id: string;
  courseKey: string;
  courseName: string;
  courseCode: string;
  color: string;
  name: string;
  score10: number;
  rawScore: number;
  rawMax: number;
  timestamp: number;
  dateLabel: string;
};

type PlottedPoint = ChartPoint & {
  x: number;
  y: number;
};

type CourseSeries = {
  key: string;
  code: string;
  name: string;
  color: string;
  points: ChartPoint[];
};

const FALLBACK_COLORS = [
  '#e06c82',
  '#34d399',
  '#60a5fa',
  '#fbbf24',
  '#a78bfa',
  '#f472b6',
  '#2dd4bf',
];

const PAD = { top: 28, right: 24, bottom: 30, left: 38 };

export function getCourseKey(course: Course): string {
  return course.id ? `id:${course.id}` : `code:${(course.code || course.name).toLowerCase()}`;
}

export function matchGradeToCourseKey(grade: ExamResult, courses: Course[]): string {
  const matchedCourse = courses.find(
    c =>
      (c.id && String(grade.courseId) === String(c.id)) ||
      (c.code && grade.courseCode?.toLowerCase() === c.code.toLowerCase()) ||
      (c.name && grade.courseName?.toLowerCase() === c.name.toLowerCase())
  );
  if (matchedCourse) return getCourseKey(matchedCourse);
  return grade.courseId
    ? `id:${grade.courseId}`
    : `name:${(grade.courseName || 'unknown').toLowerCase()}`;
}

function normalizeScore10(grade: ExamResult): number {
  if (!grade.maxScore || grade.maxScore <= 0) return 0;
  return Math.max(0, Math.min(10, (grade.score / grade.maxScore) * 10));
}

function formatShortDate(ts?: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' });
}

export function CourseGradesLineChart({
  courses,
  grades,
  courseAverages,
  target,
  selectedCourseKey: controlledKey,
  onSelectCourseKey,
  hideFilters = false,
}: CourseGradesLineChartProps) {
  const [internalKey, setInternalKey] = useState<string>('all');
  const selectedCourseKey = controlledKey ?? internalKey;
  const setSelectedCourseKey = (key: string) => {
    if (onSelectCourseKey) onSelectCourseKey(key);
    else setInternalKey(key);
  };

  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [hoveredBarKey, setHoveredBarKey] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({ width: 760, height: 280 });

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;

    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setSize({
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      }
    };

    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const seriesList = useMemo<CourseSeries[]>(() => {
    const courseMeta = new Map<string, { code: string; name: string; color: string }>();

    courses.forEach((course, idx) => {
      const key = getCourseKey(course);
      courseMeta.set(key, {
        code: course.code || course.name.slice(0, 8).toUpperCase(),
        name: course.name,
        color: course.color || FALLBACK_COLORS[idx % FALLBACK_COLORS.length],
      });
    });

    const grouped = new Map<string, ChartPoint[]>();

    grades.forEach((grade, idx) => {
      const key = matchGradeToCourseKey(grade, courses);

      if (!courseMeta.has(key)) {
        courseMeta.set(key, {
          code: grade.courseCode || (grade.courseName || 'LMS').slice(0, 8).toUpperCase(),
          name: grade.courseName || 'Khóa học',
          color: FALLBACK_COLORS[courseMeta.size % FALLBACK_COLORS.length],
        });
      }

      const meta = courseMeta.get(key)!;
      const ts = grade.gradedAt || idx + 1;
      const list = grouped.get(key) || [];
      list.push({
        id: `${key}-${grade.id}-${idx}`,
        courseKey: key,
        courseName: meta.name,
        courseCode: meta.code,
        color: meta.color,
        name: grade.name,
        score10: normalizeScore10(grade),
        rawScore: grade.score,
        rawMax: grade.maxScore || 10,
        timestamp: ts,
        dateLabel: formatShortDate(grade.gradedAt),
      });
      grouped.set(key, list);
    });

    const result: CourseSeries[] = [];
    for (const [key, meta] of courseMeta.entries()) {
      const pts = (grouped.get(key) || []).sort((a, b) => a.timestamp - b.timestamp);
      result.push({
        key,
        code: meta.code,
        name: meta.name,
        color: meta.color,
        points: pts,
      });
    }

    return result;
  }, [courses, grades]);

  const bars = useMemo<CourseAverageBar[]>(() => {
    if (courseAverages && courseAverages.length > 0) return courseAverages;
    return seriesList.map(s => {
      const avg = s.points.length
        ? s.points.reduce((sum, p) => sum + p.score10, 0) / s.points.length
        : null;
      return {
        key: s.key,
        code: s.code,
        name: s.name,
        color: s.color,
        average: avg,
        count: s.points.length,
      };
    });
  }, [courseAverages, seriesList]);

  const isAllMode = selectedCourseKey === 'all';
  const activeSeries = useMemo(() => {
    if (isAllMode) return seriesList.filter(s => s.points.length > 0);
    return seriesList.filter(s => s.key === selectedCourseKey && s.points.length > 0);
  }, [isAllMode, seriesList, selectedCourseKey]);

  const allVisiblePoints = useMemo(() => {
    return activeSeries.flatMap(s => s.points).sort((a, b) => a.timestamp - b.timestamp);
  }, [activeSeries]);

  const svgW = Math.max(280, size.width);
  const svgH = Math.max(180, size.height);
  const plotW = Math.max(120, svgW - PAD.left - PAD.right);
  const plotH = Math.max(80, svgH - PAD.top - PAD.bottom);
  const yForScore = (score: number) =>
    PAD.top + plotH - (Math.max(0, Math.min(10, score)) / 10) * plotH;

  // Line chart geometry (specific course mode)
  const { plottedSeries, plottedFlat, xTicks } = useMemo(() => {
    if (isAllMode || allVisiblePoints.length === 0) {
      return {
        plottedSeries: [] as Array<{ series: CourseSeries; coords: PlottedPoint[] }>,
        plottedFlat: [] as PlottedPoint[],
        xTicks: [] as Array<{ x: number; label: string }>,
      };
    }

    const timestamps = allVisiblePoints.map(p => p.timestamp);
    const minTs = Math.min(...timestamps);
    const maxTs = Math.max(...timestamps);
    const span = maxTs - minTs;

    const xScale = (pt: ChartPoint, indexInAll: number) => {
      if (allVisiblePoints.length === 1) return PAD.left + plotW / 2;
      if (span <= 0) {
        return PAD.left + (indexInAll / (allVisiblePoints.length - 1)) * plotW;
      }
      return PAD.left + ((pt.timestamp - minTs) / span) * plotW;
    };

    const pSeries = activeSeries.map(series => ({
      series,
      coords: series.points.map(pt => {
        const idx = allVisiblePoints.indexOf(pt);
        return {
          ...pt,
          x: xScale(pt, idx >= 0 ? idx : 0),
          y: yForScore(pt.score10),
        };
      }),
    }));

    const pFlat = pSeries.flatMap(item => item.coords);
    const tickCandidates = allVisiblePoints.map((pt, i) => ({
      x: xScale(pt, i),
      label: pt.dateLabel !== '—' ? pt.dateLabel : `#${i + 1}`,
    }));

    const ticks: Array<{ x: number; label: string }> = [];
    for (const t of tickCandidates) {
      if (ticks.length === 0 || Math.abs(t.x - ticks[ticks.length - 1].x) >= 60) {
        ticks.push(t);
      }
    }

    return { plottedSeries: pSeries, plottedFlat: pFlat, xTicks: ticks };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAllMode, activeSeries, allVisiblePoints, plotW, plotH]);

  const hoveredGroup = useMemo(() => {
    if (!hoveredId || isAllMode) return null;
    const primary = plottedFlat.find(p => p.id === hoveredId);
    if (!primary) return null;
    const colocated = plottedFlat.filter(p => Math.hypot(p.x - primary.x, p.y - primary.y) <= 8);
    return { primary, items: colocated.length > 0 ? colocated : [primary] };
  }, [hoveredId, isAllMode, plottedFlat]);

  const hoveredBar = useMemo(() => {
    if (!hoveredBarKey || !isAllMode) return null;
    const idx = bars.findIndex(b => b.key === hoveredBarKey);
    if (idx < 0) return null;
    const bar = bars[idx];
    const slotW = plotW / Math.max(1, bars.length);
    const centerX = PAD.left + slotW * (idx + 0.5);
    const barY = yForScore(bar.average ?? 0);
    return { bar, centerX, barY };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hoveredBarKey, isAllMode, bars, plotW, plotH]);

  const handleSvgMouseMove = (event: React.MouseEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;

    if (isAllMode) {
      if (bars.length === 0 || mx < PAD.left || mx > svgW - PAD.right) {
        setHoveredBarKey(null);
        return;
      }
      const slotW = plotW / bars.length;
      const idx = Math.min(bars.length - 1, Math.max(0, Math.floor((mx - PAD.left) / slotW)));
      setHoveredBarKey(bars[idx]?.key ?? null);
      return;
    }

    if (plottedFlat.length === 0) return;
    let nearest: PlottedPoint | null = null;
    let bestDist = Math.max(36, Math.min(64, plotW * 0.06));
    for (const pt of plottedFlat) {
      const dist = Math.hypot(pt.x - mx, pt.y - my);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = pt;
      }
    }
    setHoveredId(nearest ? nearest.id : null);
  };

  const totalPoints = useMemo(() => seriesList.reduce((sum, s) => sum + s.points.length, 0), [seriesList]);
  const selectedSeriesMeta = seriesList.find(s => s.key === selectedCourseKey);
  const selectedCourseAverage = useMemo(() => {
    if (isAllMode || allVisiblePoints.length === 0) return null;
    return allVisiblePoints.reduce((sum, p) => sum + p.score10, 0) / allVisiblePoints.length;
  }, [isAllMode, allVisiblePoints]);

  return (
    <section className="home-learning-chart-card" aria-label="Biểu đồ điểm theo khóa học">
      <div className="home-learning-chart-head">
        <div className="home-learning-panel-title">
          {isAllMode ? <BarChart3 size={16} /> : <LineChart size={16} />}
          {isAllMode
            ? 'Điểm trung bình theo khóa học'
            : `Diễn biến điểm · ${selectedSeriesMeta?.name || selectedCourseKey}`}
          <span className="home-learning-panel-meta">
            {isAllMode ? `${bars.length} khóa học` : `${allVisiblePoints.length} đầu điểm`}
          </span>
        </div>

        {!isAllMode && selectedCourseAverage !== null && (
          <div
            className={`home-learning-chart-avg-pill ${
              typeof target === 'number'
                ? selectedCourseAverage >= target
                  ? 'pass'
                  : 'fail'
                : ''
            }`}
          >
            <span>Trung bình môn:</span>
            <strong>{selectedCourseAverage.toFixed(1)}/10</strong>
          </div>
        )}

        {!hideFilters && (
          <div className="home-learning-chart-filters" role="tablist" aria-label="Lọc theo khóa học">
            <button
              type="button"
              role="tab"
              aria-selected={isAllMode}
              className={`home-learning-chart-filter ${isAllMode ? 'active' : ''}`}
              onClick={() => setSelectedCourseKey('all')}
            >
              Tất cả ({totalPoints})
            </button>
            {seriesList.map(series => (
              <button
                key={series.key}
                type="button"
                role="tab"
                aria-selected={selectedCourseKey === series.key}
                className={`home-learning-chart-filter ${selectedCourseKey === series.key ? 'active' : ''}`}
                onClick={() => setSelectedCourseKey(series.key)}
                title={series.name}
              >
                <span className="home-learning-chart-dot" style={{ background: series.color }} />
                <span>{series.code}</span>
                <small>{series.points.length}</small>
              </button>
            ))}
          </div>
        )}
      </div>

      {(isAllMode ? bars.length === 0 : allVisiblePoints.length === 0) ? (
        <div className="home-learning-chart-empty" ref={bodyRef}>
          <p>
            {isAllMode
              ? 'Chưa có khóa học nào để hiển thị biểu đồ.'
              : 'Khóa học này chưa có đầu điểm nào để vẽ biểu đồ đường.'}
          </p>
        </div>
      ) : (
        <div className="home-learning-chart-body" ref={bodyRef}>
          <svg
            width={svgW}
            height={svgH}
            viewBox={`0 0 ${svgW} ${svgH}`}
            className="home-learning-chart-svg"
            role="img"
            aria-label={isAllMode ? 'Biểu đồ cột điểm trung bình các khóa học' : 'Biểu đồ đường điểm số theo thời gian'}
            onMouseMove={handleSvgMouseMove}
            onMouseLeave={() => {
              setHoveredId(null);
              setHoveredBarKey(null);
            }}
          >
            <defs>
              {activeSeries.map(series => (
                <linearGradient
                  key={`grad-${series.key}`}
                  id={`grade-area-${series.key.replace(/[^a-zA-Z0-9_-]/g, '_')}`}
                  x1="0"
                  y1="0"
                  x2="0"
                  y2="1"
                >
                  <stop offset="0%" stopColor={series.color} stopOpacity="0.28" />
                  <stop offset="100%" stopColor={series.color} stopOpacity="0.0" />
                </linearGradient>
              ))}
            </defs>

            {/* Horizontal grid lines & Y-axis labels */}
            {[0, 2.5, 5, 7.5, 10].map(val => {
              const y = yForScore(val);
              return (
                <g key={`y-${val}`}>
                  <line
                    x1={PAD.left}
                    y1={y}
                    x2={svgW - PAD.right}
                    y2={y}
                    stroke="rgba(255, 255, 255, 0.07)"
                    strokeWidth="1"
                  />
                  <text
                    x={PAD.left - 8}
                    y={y + 3.5}
                    textAnchor="end"
                    fill="#94a3b8"
                    fontSize="10.5"
                  >
                    {val}
                  </text>
                </g>
              );
            })}

            {/* Target reference line */}
            {typeof target === 'number' && target > 0 && target <= 10 && (
              <g>
                <line
                  x1={PAD.left}
                  y1={yForScore(target)}
                  x2={svgW - PAD.right}
                  y2={yForScore(target)}
                  stroke="rgba(224, 108, 130, 0.55)"
                  strokeWidth="1.2"
                  strokeDasharray="4 4"
                />
                <text
                  x={svgW - PAD.right}
                  y={yForScore(target) - 6}
                  textAnchor="end"
                  fill="#f7cbd4"
                  fontSize="10.5"
                >
                  Mục tiêu {target.toFixed(1)}
                </text>
              </g>
            )}

            {isAllMode ? (
              /* Column Chart for All Courses */
              bars.map((bar, idx) => {
                const slotW = plotW / bars.length;
                const barW = Math.max(24, Math.min(slotW * 0.56, 160));
                const barRadius = Math.min(10, Math.max(4, barW * 0.08));
                const centerX = PAD.left + slotW * (idx + 0.5);
                const x = centerX - barW / 2;
                const hasScore = bar.average !== null;
                const val = bar.average ?? 0;
                const topY = yForScore(val);
                const baseY = PAD.top + plotH;
                const barH = hasScore ? Math.max(4, baseY - topY) : 4;
                const isHovered = hoveredBarKey === bar.key;

                return (
                  <g
                    key={bar.key}
                    style={{ cursor: 'pointer' }}
                    onClick={() => setSelectedCourseKey(bar.key)}
                  >
                    {isHovered && (
                      <rect
                        x={PAD.left + slotW * idx + 4}
                        y={PAD.top}
                        width={Math.max(0, slotW - 8)}
                        height={plotH}
                        rx={10}
                        fill="rgba(255, 255, 255, 0.03)"
                      />
                    )}
                    <rect
                      x={x}
                      y={hasScore ? topY : baseY - 4}
                      width={barW}
                      height={barH}
                      rx={barRadius}
                      fill={hasScore ? bar.color : 'rgba(148, 163, 184, 0.22)'}
                      fillOpacity={isHovered ? 1 : 0.85}
                      stroke={isHovered ? '#fff' : 'transparent'}
                      strokeOpacity={0.35}
                      strokeWidth={1.5}
                    />
                    <text
                      x={centerX}
                      y={(hasScore ? topY : baseY - 4) - 8}
                      textAnchor="middle"
                      fill={hasScore ? '#f8fafc' : '#64748b'}
                      fontSize="11.5"
                      fontWeight="600"
                    >
                      {hasScore ? val.toFixed(1) : '—'}
                    </text>
                    <text
                      x={centerX}
                      y={svgH - 9}
                      textAnchor="middle"
                      fill={isHovered ? '#fff' : '#94a3b8'}
                      fontSize="11"
                      fontWeight={isHovered ? '600' : '400'}
                    >
                      <title>{bar.name}</title>
                      {bar.code}
                    </text>
                  </g>
                );
              })
            ) : (
              /* Line Chart for a Specific Course */
              <>
                {hoveredGroup && (
                  <line
                    x1={hoveredGroup.primary.x}
                    y1={PAD.top}
                    x2={hoveredGroup.primary.x}
                    y2={PAD.top + plotH}
                    stroke="rgba(255, 255, 255, 0.16)"
                    strokeWidth="1"
                    strokeDasharray="3 3"
                  />
                )}

                {xTicks.map((tick, idx) => (
                  <text
                    key={`x-${idx}`}
                    x={tick.x}
                    y={svgH - 8}
                    textAnchor="middle"
                    fill="#94a3b8"
                    fontSize="10.5"
                  >
                    {tick.label}
                  </text>
                ))}

                {plottedSeries.map(({ series, coords }) => {
                  const polylinePoints = coords.map(c => `${c.x},${c.y}`).join(' ');
                  const showArea = coords.length > 1;
                  const areaPath = showArea
                    ? `M ${coords[0].x},${PAD.top + plotH} L ${coords.map(c => `${c.x},${c.y}`).join(' L ')} L ${coords[coords.length - 1].x},${PAD.top + plotH} Z`
                    : '';

                  return (
                    <g key={series.key}>
                      {showArea && (
                        <path
                          d={areaPath}
                          fill={`url(#grade-area-${series.key.replace(/[^a-zA-Z0-9_-]/g, '_')})`}
                        />
                      )}
                      {coords.length > 1 && (
                        <polyline
                          fill="none"
                          stroke={series.color}
                          strokeWidth="2.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          points={polylinePoints}
                        />
                      )}
                      {coords.map(pt => {
                        const isHovered = hoveredGroup?.items.some(item => item.id === pt.id) ?? false;
                        return (
                          <g key={pt.id}>
                            {isHovered && (
                              <circle cx={pt.x} cy={pt.y} r={10} fill={pt.color} fillOpacity={0.2} />
                            )}
                            <circle
                              cx={pt.x}
                              cy={pt.y}
                              r={isHovered ? 6 : 4.5}
                              fill={series.color}
                              stroke="#140c16"
                              strokeWidth="2"
                            />
                            {(coords.length <= 8 || isHovered) && (
                              <text
                                x={pt.x}
                                y={pt.y - 10}
                                textAnchor="middle"
                                fill="#f8fafc"
                                fontSize="10.5"
                                fontWeight="600"
                              >
                                {pt.score10.toFixed(1)}
                              </text>
                            )}
                          </g>
                        );
                      })}
                    </g>
                  );
                })}
              </>
            )}
          </svg>

          {isAllMode && hoveredBar && (
            <div
              className="home-learning-chart-tooltip"
              style={{
                left: hoveredBar.centerX > svgW * 0.6 ? undefined : Math.max(PAD.left, hoveredBar.centerX + 12),
                right: hoveredBar.centerX > svgW * 0.6 ? Math.max(12, svgW - hoveredBar.centerX + 12) : undefined,
                top: Math.max(8, Math.min(svgH - 60, hoveredBar.barY - 10)),
              }}
            >
              <div className="home-learning-chart-tooltip-row">
                <span className="home-learning-chart-dot" style={{ background: hoveredBar.bar.color }} />
                <strong>{hoveredBar.bar.name}</strong>
                <span>· {hoveredBar.bar.count} đầu điểm</span>
                <em>
                  {hoveredBar.bar.average !== null ? `${hoveredBar.bar.average.toFixed(1)}/10` : 'Chưa có điểm'}
                </em>
              </div>
            </div>
          )}

          {!isAllMode && hoveredGroup && (
            <div
              className="home-learning-chart-tooltip"
              style={{
                left: hoveredGroup.primary.x > svgW * 0.6 ? undefined : Math.max(PAD.left, hoveredGroup.primary.x + 12),
                right: hoveredGroup.primary.x > svgW * 0.6 ? Math.max(12, svgW - hoveredGroup.primary.x + 12) : undefined,
                top: Math.max(8, Math.min(svgH - 64, hoveredGroup.primary.y - 14)),
              }}
            >
              {hoveredGroup.items.map(item => (
                <div key={item.id} className="home-learning-chart-tooltip-row">
                  <span className="home-learning-chart-dot" style={{ background: item.color }} />
                  <strong>{item.courseName}</strong>
                  <span>· {item.name}</span>
                  <em>
                    {item.score10.toFixed(1)}/10 ({formatGrade(item.rawScore)}/{formatGrade(item.rawMax)})
                    {item.dateLabel !== '—' ? ` · ${item.dateLabel}` : ''}
                  </em>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
