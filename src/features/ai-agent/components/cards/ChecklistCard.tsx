import React from 'react';
import Svg, { Path, Rect } from 'react-native-svg';

import { View, Text } from '@/tw';
import { Icon } from '@/components/Icon';
import { colors } from '@/theme';
import type { ChecklistItem } from '../../types';

const DONE = '#4cbb5e';
const ISSUE = '#c0392b';
const PENDING = '#c6ccd6';
/** The card's tint, after the reference's lavender panel, in Hestia's blue. */
const PANEL = '#eef1f8';

interface ChecklistCardProps {
  title?: string;
  items: ChecklistItem[];
  scaleX: number;
}

/**
 * A review, step by step: ✓ for done, a red count for issues, grey for not
 * yet. As in the reference, the list sits in a white card on a tinted panel,
 * each row joined by a line to a report sheet on the right — the steps
 * feeding into the result.
 */
export default function ChecklistCard({ title, items, scaleX }: ChecklistCardProps) {
  const s = (n: number) => n * scaleX;
  const ROW = s(38);
  const listWidthShare = 0.66;
  const [width, setWidth] = React.useState(0);
  const listWidth = width * listWidthShare;
  const sheetW = s(58);
  const sheetH = s(72);
  const listH = ROW * items.length;
  const sheetTop = Math.max((listH - sheetH) / 2, 0);
  const sheetX = width - sheetW - s(4);

  return (
    <View className="rounded-2xl" style={{ backgroundColor: PANEL, padding: s(14), gap: s(10) }}>
      {title ? (
        <Text className="font-hestia-primary font-bold text-ink-primary" style={{ fontSize: s(13) }}>
          {title}
        </Text>
      ) : null}

      <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ height: listH + s(8) }}>
        {width > 0 ? (
          <>
            {/* Connectors from each row to the sheet, behind both. */}
            <Svg width={width} height={listH + s(8)} style={{ position: 'absolute' }}>
              {items.map((_, i) => {
                const fromX = listWidth;
                const fromY = s(4) + ROW * i + ROW / 2;
                const toX = sheetX;
                const toY = s(4) + sheetTop + sheetH / 2;
                const midX = (fromX + toX) / 2;
                return (
                  <Path
                    key={i}
                    d={`M${fromX},${fromY} L${midX - s(6)},${fromY} Q${midX},${fromY} ${midX},${fromY + (toY > fromY ? s(6) : toY < fromY ? -s(6) : 0)} L${midX},${toY} L${toX},${toY}`}
                    stroke="#d3d9e6"
                    strokeWidth={1}
                    fill="none"
                  />
                );
              })}
              {/* The report sheet: a page with a few lines, Hestia mark on top. */}
              <Rect
                x={sheetX}
                y={s(4) + sheetTop}
                width={sheetW}
                height={sheetH}
                rx={s(8)}
                fill="#ffffff"
                stroke="#e3e7ef"
              />
              {[0, 1, 2, 3].map((line) => (
                <Rect
                  key={line}
                  x={sheetX + s(10)}
                  y={s(4) + sheetTop + s(32) + line * s(9)}
                  width={line === 0 ? sheetW - s(20) : (sheetW - s(20)) * (line % 2 ? 0.8 : 0.65)}
                  height={s(3)}
                  rx={s(1.5)}
                  fill="#dfe8df"
                />
              ))}
            </Svg>
            <View style={{ position: 'absolute', left: sheetX + s(10), top: s(4) + sheetTop + s(8) }}>
              <Icon name="ai-assistant-mark" size={s(20)} />
            </View>

            {/* The list itself. */}
            <View
              className="rounded-xl bg-surface-primary"
              style={{ width: listWidth, marginTop: s(4), paddingHorizontal: s(10) }}
            >
              {items.map((item, i) => (
                <View
                  key={`${item.label}-${i}`}
                  className="flex-row items-center"
                  style={{
                    height: ROW,
                    gap: s(8),
                    borderTopWidth: i === 0 ? 0 : 1,
                    borderTopColor: colors.border.medium,
                  }}
                >
                  <StateMark item={item} scaleX={scaleX} />
                  <View style={{ flex: 1 }}>
                    <Text
                      className="font-hestia-primary text-ink-primary"
                      style={{ fontSize: s(12) }}
                      numberOfLines={1}
                    >
                      {item.label}
                    </Text>
                    {item.detail ? (
                      <Text
                        className="font-hestia-primary text-ink-tertiary"
                        style={{ fontSize: s(10) }}
                        numberOfLines={1}
                      >
                        {item.detail}
                      </Text>
                    ) : null}
                  </View>
                </View>
              ))}
            </View>
          </>
        ) : null}
      </View>
    </View>
  );
}

function StateMark({ item, scaleX }: { item: ChecklistItem; scaleX: number }) {
  const size = 20 * scaleX;
  const background = item.state === 'done' ? DONE : item.state === 'issue' ? ISSUE : PENDING;
  return (
    <View
      className="items-center justify-center rounded-full"
      style={{ width: size, height: size, backgroundColor: background }}
      accessibilityLabel={item.state === 'issue' ? `${item.count ?? ''} issues` : item.state}
    >
      {item.state === 'issue' ? (
        <Text className="font-hestia-primary font-bold text-ink-white" style={{ fontSize: size * 0.55 }}>
          {item.count ?? '!'}
        </Text>
      ) : item.state === 'done' ? (
        <Text className="font-bold text-ink-white" style={{ fontSize: size * 0.6, lineHeight: size * 0.75 }}>
          ✓
        </Text>
      ) : (
        <Text className="text-ink-white" style={{ fontSize: size * 0.6 }}>
          ·
        </Text>
      )}
    </View>
  );
}
