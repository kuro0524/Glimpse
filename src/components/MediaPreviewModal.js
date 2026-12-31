// アルバム内の写真一覧で長押ししたときの拡大表示（iOS写真アプリの長押しプレビューのイメージ）。
// メモリを増やさないよう、表示するのは同時に1枚だけ。親は表示しない時にこの部品ごと外すので、
// 閉じると画像も動画プレイヤーも解放される。
import React, { useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  Image,
  Modal,
  Animated,
  Pressable,
  TouchableOpacity,
  StyleSheet,
  useWindowDimensions,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { VideoView, useVideoPlayer } from 'expo-video';
import ModalPrivacyCover, { useModalPrivacy } from './ModalPrivacyCover';

const ACTIONS_HEIGHT = 112; // ボタン2つ＋余白

// 動画は音を消してくり返し再生する。プレイヤーはこの部品の中に1つだけで、
// 部品が外れる（拡大表示を閉じる）と useVideoPlayer が解放する
function PreviewVideo({ uri, width, height }) {
  const player = useVideoPlayer(uri, p => {
    p.loop = true;
    p.muted = true;
    p.play();
  });

  // 閉じる時は解放の前に止めておく（解放が遅れても音や再生が残らないように）
  useEffect(() => () => {
    try { player.pause(); } catch (_) {}
  }, [player]);

  return (
    <VideoView
      player={player}
      style={{ width, height, backgroundColor: '#000' }}
      contentFit="contain"
      nativeControls={false}
      allowsPictureInPicture={false}
    />
  );
}

/**
 * photo: 表示する写真・動画（null の時は親がこの部品を描画しない）
 * showActions: ふだんの長押し（保存・削除ボタンを出し、外をタップで閉じる）なら true。
 *              複数選択中の長押し（ボタンなし、指を離すと閉じる）なら false
 */
export default function MediaPreviewModal({ photo, showActions, onClose, onSave, onDelete }) {
  const { width: winW, height: winH } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { hidden, covered } = useModalPrivacy(true, onClose);
  const isVideo = photo.media_type === 'video';

  // 縦横比。保存されていない写真は画像のヘッダーから読む（画像全体は読み込まない）
  const [ratio, setRatio] = useState(() =>
    photo.width && photo.height ? photo.height / photo.width : null
  );
  useEffect(() => {
    if (ratio != null || isVideo) return;
    let alive = true;
    Image.getSize(
      photo.uri,
      (w, h) => { if (alive && w && h) setRatio(h / w); },
      () => { if (alive) setRatio(1); }
    );
    return () => { alive = false; };
  }, [photo.uri, ratio, isVideo]);

  // 画面の幅に合わせ、縦に入りきらない時は全体が見える大きさまで縮める（切り取らない）
  const r = ratio ?? (isVideo ? 9 / 16 : 1);
  const maxW = winW;
  const maxH = winH - insets.top - insets.bottom - 32 - (showActions ? ACTIONS_HEIGHT : 0);
  let w = maxW;
  let h = w * r;
  if (h > maxH) {
    h = maxH;
    w = h / r;
  }

  // ふわっと拡大して出す
  const scale = useRef(new Animated.Value(0.9)).current;
  const opacity = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.parallel([
      Animated.spring(scale, { toValue: 1, useNativeDriver: true, speed: 20, bounciness: 6 }),
      Animated.timing(opacity, { toValue: 1, duration: 150, useNativeDriver: true }),
    ]).start();
  }, [scale, opacity]);

  return (
    <Modal visible={!hidden} transparent animationType="none" onRequestClose={onClose} statusBarTranslucent>
      {/* 写真の外（暗い背景）をタップすると閉じる */}
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Animated.View style={[StyleSheet.absoluteFill, styles.dim, { opacity }]} />
        <Animated.View style={{ alignItems: 'center', opacity, transform: [{ scale }] }}>
          {/* 写真自体のタップでは閉じない */}
          <Pressable onPress={() => {}}>
            {isVideo ? (
              <PreviewVideo uri={photo.uri} width={w} height={h} />
            ) : (
              <Image
                source={{ uri: photo.uri }}
                style={{ width: w, height: h, backgroundColor: '#000' }}
                resizeMode="contain"
              />
            )}
          </Pressable>

          {showActions && (
            // ボタンの周り（区切り線など）を押しても閉じないよう、タッチをここで受け止める
            <View
              style={[styles.actions, { width: Math.min(winW - 32, 400) }]}
              onStartShouldSetResponder={() => true}
            >
              <TouchableOpacity style={styles.actionRow} onPress={onSave} activeOpacity={0.6}>
                <Text style={styles.actionText}>カメラロールに保存</Text>
                <Ionicons name="download-outline" size={20} color="#EBEBF5" />
              </TouchableOpacity>
              <View style={styles.sep} />
              <TouchableOpacity style={styles.actionRow} onPress={onDelete} activeOpacity={0.6}>
                <Text style={[styles.actionText, styles.destructive]}>削除</Text>
                <Ionicons name="trash-outline" size={20} color="#FF453A" />
              </TouchableOpacity>
            </View>
          )}
        </Animated.View>
      </Pressable>
      <ModalPrivacyCover covered={covered} />
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  dim: { backgroundColor: 'rgba(0,0,0,0.85)' },
  actions: {
    marginTop: 12,
    backgroundColor: '#2C2C2E',
    borderRadius: 12,
    overflow: 'hidden',
  },
  actionRow: {
    height: 50,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  actionText: { color: '#EBEBF5', fontSize: 16 },
  destructive: { color: '#FF453A' },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: '#48484A' },
});
