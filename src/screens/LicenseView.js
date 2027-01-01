import React from 'react';
import { ScrollView, StyleSheet, Text } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SFACE_LICENSE } from '../utils/sfaceLicense';

export default function LicenseView() {
  const insets = useSafeAreaInsets();
  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 24 }]}
    >
      <Text style={styles.title}>SFace</Text>
      <Text style={styles.note}>
        「人物別」の表示に、OpenCV Zoo の顔認識モデル SFace（face_recognition_sface_2021dec）を使っています。
        Core ML の形式に変換し、サイズを小さくする変更を加えています。
      </Text>
      <Text style={styles.note}>https://github.com/opencv/opencv_zoo</Text>
      <Text style={styles.note}>Apache License 2.0</Text>
      <Text style={styles.license} selectable>{SFACE_LICENSE}</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#1C1C1E' },
  content: { padding: 16, gap: 8 },
  title: { color: '#EBEBF5', fontSize: 18, fontWeight: '600' },
  note: { color: '#EBEBF5', fontSize: 14, lineHeight: 21 },
  license: { color: '#8E8E93', fontSize: 11, lineHeight: 16, marginTop: 8 },
});
