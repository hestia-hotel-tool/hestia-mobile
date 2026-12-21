import React, { useState } from 'react';
import Svg, { Circle, Line, Path, Text as SvgText } from 'react-native-svg';

import { View, Text } from '@/tw';
import { colors } from '@/theme';
import type { AssistantChart, AssistantFigure } from '../../types';

/** Green for good news, red for bad, whichever way the number moved. */
const GOOD = '#2fae57';
const BAD = colors.status.dirty;
/** The current period: the brand blue, with a soft fill under it. */
const LINE = colors.primary.main;
/** The comparison period: a quieter, dashed line. */
const LINE_PREVIOUS = '#a3b4cc';
const GRID = '#e6e9ef';
const TILE = '#f6f4f1';

interface ReportCardProps {
  title?: string;
  figures: AssistantFigure[];
  chart?: AssistantChart;
  scaleX: number;
}

/**
 * Figures, and optionally a line chart, under an answer.
 *
 * Laid out like the reference: the chart on the left with its legend under
 * it, the figures as a 2×2 grid of tiles on the right. When the card is too
 * narrow for both (a figures-only report, or a small phone) they stack.
 */
export default function ReportCard({ title, figures, chart, scaleX }: ReportCardProps) {
  const s = (n: number) => n * scaleX;
  const [width, setWidth] = useState(0);
  const sideBySide = !!chart && figures.length > 0 && width >= s(290);
  const GAP = s(10);
  const TILE_GAP = s(6);
  /** As in the reference: the chart a little wider than the tiles beside it. */
  const chartWidth = sideBySide ? (width - GAP) * 0.54 : width;
  const tilesWidth = sideBySide ? width - GAP - chartWidth : width;

  return (
    <View
      className="rounded-2xl border border-border-medium bg-surface-primary"
      style={{ padding: s(12), gap: s(10) }}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width - s(24))}
    >
      {title ? (
        <Text className="font-hestia-primary font-bold text-ink-primary" style={{ fontSize: s(13) }}>
          {title}
        </Text>
      ) : null}

      {/*
        Explicit widths, not flex shares: with flex the tiles' text pushed
        their column wider than its share and over the chart.
      */}
      <View style={{ flexDirection: sideBySide ? 'row' : 'column', gap: GAP }}>
        {chart && width > 0 ? (
          <LineChart
            chart={chart}
            width={chartWidth}
            height={sideBySide ? s(140) : s(150)}
            scaleX={scaleX}
          />
        ) : null}

        {figures.length > 0 && width > 0 ? (
          <View style={{ width: tilesWidth, flexDirection: 'row', flexWrap: 'wrap', gap: TILE_GAP }}>
            {figures.map((figure, i) => (
              <FigureTile
                key={`${figure.label}-${i}`}
                figure={figure}
                width={(tilesWidth - TILE_GAP) / 2}
                compact={sideBySide}
                scaleX={scaleX}
              />
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}

function FigureTile({
  figure,
  width,
  compact,
  scaleX,
}: {
  figure: AssistantFigure;
  width: number;
  compact: boolean;
  scaleX: number;
}) {
  const s = (n: number) => n * scaleX;
  const change = figure.change;
  return (
    <View
      style={{
        backgroundColor: TILE,
        borderRadius: s(10),
        paddingHorizontal: s(compact ? 7 : 10),
        paddingVertical: s(compact ? 6 : 9),
        // Two to a row, whatever the width.
        width,
        gap: s(2),
      }}
    >
      <Text
        className="font-hestia-primary text-ink-tertiary"
        style={{ fontSize: s(compact ? 9 : 11) }}
        numberOfLines={1}
      >
        {figure.label}
      </Text>
      <Text
        className="font-hestia-primary font-bold text-ink-primary"
        style={{ fontSize: s(compact ? 15 : 19) }}
        numberOfLines={1}
        adjustsFontSizeToFit
      >
        {figure.value}
      </Text>
      {change ? (
        <Text
          className="font-hestia-primary"
          style={{ fontSize: s(compact ? 9 : 11), color: change.good ? GOOD : BAD }}
          numberOfLines={1}
        >
          {change.direction === 'up' ? '▲' : '▼'} {change.text}
        </Text>
      ) : figure.note ? (
        <Text
          className="font-hestia-primary text-ink-tertiary"
          style={{ fontSize: s(compact ? 9 : 11) }}
          numberOfLines={1}
        >
          {figure.note}
        </Text>
      ) : null}
    </View>
  );
}

/** 0, then a round top a little above the highest value (30k → 60k style). */
function niceMax(max: number): number {
  if (max <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(max));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (step * magnitude >= max) return step * magnitude;
  }
  return 10 * magnitude;
}

function formatTick(n: number): string {
  if (n >= 1000) return `${Math.round(n / 100) / 10}k`.replace('.0k', 'k');
  return String(Math.round(n * 10) / 10);
}

function LineChart({
  chart,
  width,
  height,
  scaleX,
}: {
  chart: AssistantChart;
  width: number;
  height: number;
  scaleX: number;
}) {
  const s = (n: number) => n * scaleX;
  const left = s(chart.yLabel ? 30 : 22);
  const right = s(6);
  const top = s(6);
  const bottom = s(chart.xLabel ? 30 : 18);
  const plotW = Math.max(width - left - right, 10);
  const plotH = Math.max(height - top - bottom, 10);

  const all = chart.series.flatMap((series) => series.values);
  const max = niceMax(Math.max(...all, 0));
  const n = chart.labels.length;
  const x = (i: number) => left + (n === 1 ? plotW / 2 : (plotW * i) / (n - 1));
  const y = (v: number) => top + plotH - (Math.max(v, 0) / max) * plotH;

  const linePath = (values: number[]) =>
    values.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const areaPath = (values: number[]) =>
    `${linePath(values)} L${x(n - 1).toFixed(1)},${(top + plotH).toFixed(1)} L${x(0).toFixed(1)},${(top + plotH).toFixed(1)} Z`;

  // Solid (current) drawn last so it sits on top of the comparison.
  const ordered = [...chart.series].sort((a, b) => (a.style === b.style ? 0 : a.style === 'dashed' ? -1 : 1));
  const tickSize = s(8);

  return (
    <View style={{ width, gap: s(6) }}>
      {chart.title ? (
        <Text className="font-hestia-primary text-ink-secondary" style={{ fontSize: s(11) }}>
          {chart.title}
        </Text>
      ) : null}
      <Svg width={width} height={height}>
        {/* Horizontal grid at 0, half and max, with their values. */}
        {[0, 0.5, 1].map((f) => (
          <React.Fragment key={f}>
            <Line x1={left} x2={left + plotW} y1={y(max * f)} y2={y(max * f)} stroke={GRID} strokeWidth={1} />
            <SvgText
              x={left - s(4)}
              y={y(max * f) + tickSize / 3}
              fontSize={tickSize}
              fill={colors.text.tertiary}
              textAnchor="end"
            >
              {formatTick(max * f)}
            </SvgText>
          </React.Fragment>
        ))}
        {/* A dashed guide up from each day, as in the reference. */}
        {chart.labels.map((label, i) => (
          <React.Fragment key={`${label}-${i}`}>
            <Line
              x1={x(i)}
              x2={x(i)}
              y1={top}
              y2={top + plotH}
              stroke={GRID}
              strokeWidth={1}
              strokeDasharray="2,3"
            />
            <SvgText
              x={x(i)}
              y={top + plotH + s(11)}
              fontSize={tickSize}
              fill={colors.text.primary}
              textAnchor="middle"
            >
              {label}
            </SvgText>
          </React.Fragment>
        ))}

        {ordered.map((series) => {
          const solid = series.style === 'solid';
          const stroke = solid ? LINE : LINE_PREVIOUS;
          return (
            <React.Fragment key={series.name}>
              <Path d={areaPath(series.values)} fill={stroke} fillOpacity={solid ? 0.12 : 0.08} />
              <Path
                d={linePath(series.values)}
                stroke={stroke}
                strokeWidth={solid ? 1.8 : 1.4}
                strokeDasharray={solid ? undefined : '4,3'}
                fill="none"
              />
              {solid
                ? series.values.map((v, i) => (
                    <Circle key={i} cx={x(i)} cy={y(v)} r={s(2.4)} fill={stroke} />
                  ))
                : null}
            </React.Fragment>
          );
        })}

        {chart.xLabel ? (
          <SvgText
            x={left + plotW / 2}
            y={height - s(4)}
            fontSize={tickSize}
            fill={colors.text.tertiary}
            textAnchor="middle"
          >
            {chart.xLabel}
          </SvgText>
        ) : null}
        {chart.yLabel ? (
          <SvgText
            x={s(7)}
            y={top + plotH / 2}
            fontSize={tickSize}
            fill={colors.text.tertiary}
            textAnchor="middle"
            transform={`rotate(-90, ${s(7)}, ${top + plotH / 2})`}
          >
            {chart.yLabel}
          </SvgText>
        ) : null}
      </Svg>

      {/* Legend pill: a solid stroke for this period, dashes for the last. */}
      <View className="flex-row items-center self-center rounded-full" style={{ backgroundColor: TILE, paddingHorizontal: s(10), paddingVertical: s(3), gap: s(10) }}>
        {chart.series.map((series) => (
          <View key={series.name} className="flex-row items-center" style={{ gap: s(4) }}>
            <Svg width={s(14)} height={s(4)}>
              <Line
                x1={0}
                x2={s(14)}
                y1={s(2)}
                y2={s(2)}
                stroke={series.style === 'solid' ? LINE : LINE_PREVIOUS}
                strokeWidth={1.6}
                strokeDasharray={series.style === 'solid' ? undefined : '3,2'}
              />
            </Svg>
            <Text className="font-hestia-primary text-ink-secondary" style={{ fontSize: s(9) }}>
              {series.name}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}
