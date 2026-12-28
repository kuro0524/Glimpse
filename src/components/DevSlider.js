// 開発用の簡単なスライダー（ライブラリを足さずに React Native の標準部品だけで作る）。
// 似た写真のしきい値の調整に使う。本番の画面では使わない。
import React, { useRef, useState } from 'react';
import { View, Text, StyleSheet } from 'react-native';

export default function DevSlider({ label, value, min, max, step = 0.01, onChange }) {
  const trackRef = useRef(null);
  const trackRect = useRef({ x: 0, w: 1 });
  const [dragging, setDragging] = useState(false);

  const measure = () => {
    trackRef.current?.measureInWindow((x, _y, w) => {
      trackRect.current = { x, w: Math.max(1, w) };
    });
  };

  const valueAt = (pageX) => {
    const { x, w } = trackRect.current;
    const ratio = Math.min(1, Math.max(0, (pageX - x) / w));
    const raw = min + ratio * (max - min);
    return Math.round(raw / step) * step;
  };

  const update = (e) => {
    const v = Number(valueAt(e.nativeEvent.pageX).toFixed(4));
    if (v !== value) onChange(v);
  };

  const ratio = (value - min) / (max - min);

  return (
    <View style={styles.wrap}>
      <Text style={styles.label}>
        {label} {value.toFixed(2)}
      </Text>
      <View
        ref={trackRef}
        onLayout={measure}
        style={styles.hit}
        onStartShouldSetResponder={() => true}
        onMoveShouldSetResponder={() => true}
        // 指を動かしている間は一覧のスクロールに横取りされないようにする
        onResponderTerminationRequest={() => false}
        onResponderGrant={(e) => { measure(); setDragging(true); update(e); }}
        onResponderMove={update}
        onResponderRelease={() => setDragging(false)}
        onResponderTerminate={() => setDragging(false)}
      >
        <View style={styles.track} pointerEvents="none">
          <View style={[styles.fill, { width: `${ratio * 100}%` }]} />
        </View>
        <View
          pointerEvents="none"
          style={[styles.thumb, dragging && styles.thumbActive, { left: `${ratio * 100}%` }]}
        />
      </View>
      <Text style={styles.range}>{min.toFixed(2)}〜{max.toFixed(2)}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  label: { color: '#FFD60A', fontSize: 12, fontVariant: ['tabular-nums'], width: 96 },
  hit: { flex: 1, height: 32, justifyContent: 'center' },
  track: { height: 4, borderRadius: 2, backgroundColor: '#3A3A3C', overflow: 'hidden' },
  fill: { height: 4, backgroundColor: '#FFD60A' },
  thumb: {
    position: 'absolute',
    width: 20,
    height: 20,
    marginLeft: -10,
    borderRadius: 10,
    backgroundColor: '#EBEBF5',
  },
  thumbActive: { transform: [{ scale: 1.2 }] },
  range: { color: '#636366', fontSize: 11 },
});
