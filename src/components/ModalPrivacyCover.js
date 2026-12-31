// Modal の中に置く目隠し。iOS では Modal が App.js の目隠しより手前に出るため、
// Modal ごとに中身を覆う。Modal の一番最後の子として置くこと
import React, { useEffect, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { useAppLock } from '../utils/appLock';

// hidden: Modal 自体を出してはいけない（ロック中・background）
// covered: 中身を見せてはいけない（inactive も含む）
// onHide: 隠れる時に呼ぶ。閉じる Modal は、ここに閉じる処理を渡す
export function useModalPrivacy(visible, onHide) {
  const { phase, locked } = useAppLock();
  const hidden = locked || phase === 'background';
  const onHideRef = useRef(onHide);
  onHideRef.current = onHide;

  useEffect(() => {
    if (hidden && visible) onHideRef.current?.();
  }, [hidden, visible]);

  return { hidden, covered: hidden || phase !== 'active' };
}

export default function ModalPrivacyCover({ covered }) {
  if (!covered) return null;
  return <View style={styles.cover} />;
}

const styles = StyleSheet.create({
  cover: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: '#1C1C1E',
  },
});
