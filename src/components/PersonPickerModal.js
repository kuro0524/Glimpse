// まとめる相手の人物を、顔の切り抜きと名前で選ぶ
import React, { useRef } from 'react';
import { FlatList, Modal, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import FaceThumb from './FaceThumb';
import ModalPrivacyCover, { useModalPrivacy } from './ModalPrivacyCover';

// 一番写りの良い顔。写りの良さが分からない時は大きい顔
function bestFace(faces) {
  return faces.reduce((best, f) =>
    (f.quality ?? -1) > (best.quality ?? -1) ||
    ((f.quality ?? -1) === (best.quality ?? -1) && f.faceWidth > best.faceWidth) ? f : best
  );
}

// people: [{ id, label, faces, photos }]。開いている間だけ置くこと（閉じると切り抜きも消える）
export default function PersonPickerModal({ title, people, onPick, onCancel }) {
  const insets = useSafeAreaInsets();
  const { hidden, covered } = useModalPrivacy(true, onCancel);
  const cache = useRef(new Map()).current;

  return (
    <Modal visible={!hidden} transparent animationType={covered ? 'none' : 'slide'} onRequestClose={onCancel}>
      <View style={styles.overlay}>
        <TouchableOpacity style={styles.backdrop} activeOpacity={1} onPress={onCancel} />
        <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 16) }]}>
          <View style={styles.header}>
            <Text style={styles.title} numberOfLines={1}>{title}</Text>
            <TouchableOpacity onPress={onCancel} style={styles.cancelBtn}>
              <Text style={styles.cancel}>キャンセル</Text>
            </TouchableOpacity>
          </View>
          <FlatList
            data={people}
            keyExtractor={p => p.id}
            renderItem={({ item }) => (
              <TouchableOpacity style={styles.row} onPress={() => onPick(item)}>
                <FaceThumb face={bestFace(item.faces)} size={52} cache={cache} />
                <Text style={styles.name} numberOfLines={1}>{item.label}</Text>
                <Text style={styles.count}>{item.photos.length}枚</Text>
              </TouchableOpacity>
            )}
          />
        </View>
      </View>
      <ModalPrivacyCover covered={covered} />
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: 'rgba(0,0,0,0.5)' },
  sheet: { backgroundColor: '#2C2C2E', borderTopLeftRadius: 14, borderTopRightRadius: 14, maxHeight: '70%' },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: '#3A3A3C',
  },
  title: { flex: 1, color: '#EBEBF5', fontSize: 16, fontWeight: '600' },
  cancelBtn: { alignSelf: 'stretch', justifyContent: 'center', paddingLeft: 16 },
  cancel: { color: '#EBEBF5', fontSize: 15 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 8 },
  name: { flex: 1, color: '#EBEBF5', fontSize: 16 },
  count: { color: '#8E8E93', fontSize: 14 },
});
