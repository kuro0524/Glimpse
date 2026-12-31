import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View,
  Text,
  FlatList,
  Image,
  TouchableOpacity,
  StyleSheet,
  useWindowDimensions,
  StatusBar,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { GestureDetector, Gesture } from 'react-native-gesture-handler';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
} from 'react-native-reanimated';
import { VideoView, useVideoPlayer } from 'expo-video';
import * as Sharing from 'expo-sharing';
import * as db from '../utils/db';
import { showAlert } from '../utils/appLock';

function PhotoPage({ photo, onTap, pageW, pageH }) {
  const [broken, setBroken] = useState(false);
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);

  const pinch = Gesture.Pinch()
    .onBegin(() => { savedScale.value = scale.value; })
    .onUpdate((e) => {
      scale.value = Math.max(1, Math.min(5, savedScale.value * e.scale));
    })
    .onEnd(() => {
      savedScale.value = scale.value;
      if (scale.value < 1.08) {
        scale.value = withSpring(1, { damping: 15 });
        savedScale.value = 1;
      }
    });

  const tap = Gesture.Tap()
    .maxDuration(200)
    .runOnJS(true)
    .onEnd(() => onTap());

  const animStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  return (
    <GestureDetector gesture={Gesture.Simultaneous(pinch, tap)}>
      <Animated.View style={[styles.page, { width: pageW, height: pageH }, animStyle]}>
        {broken ? (
          <View style={styles.brokenPage}>
            <Ionicons name="image-outline" size={48} color="#636366" />
            <Text style={styles.brokenText}>この写真は読み込めません</Text>
            <Text style={styles.brokenHint}>ファイルが見つかりません。削除してください。</Text>
          </View>
        ) : (
          <Image
            source={{ uri: photo.uri }}
            style={{ width: pageW, height: pageH }}
            resizeMode="contain"
            onError={() => setBroken(true)}
          />
        )}
      </Animated.View>
    </GestureDetector>
  );
}

function VideoPage({ photo, isActive, isMuted, onTap, pageW, pageH }) {
  // ここでは再生しない。前後のページ（画面外）の動画まで再生・デコードが始まってしまうため、
  // 再生は下の isActive の時だけにする
  const player = useVideoPlayer(photo.uri, p => {
    p.loop = true;
    p.muted = true;
  });

  useEffect(() => {
    if (isActive) {
      player.play();
    } else {
      player.pause();
    }
  }, [isActive, player]);

  useEffect(() => {
    player.muted = isMuted;
  }, [isMuted, player]);

  return (
    <TouchableOpacity
      style={[styles.page, { width: pageW, height: pageH }]}
      activeOpacity={1}
      onPress={onTap}
    >
      <VideoView
        player={player}
        style={{ width: pageW, height: pageH }}
        nativeControls={true}
        contentFit="contain"
      />
    </TouchableOpacity>
  );
}

export default function PhotoViewerView({ navigation, route }) {
  // photoIds があれば（似た写真のグループから開いた時）、その写真だけをその順で表示する
  const { albumId, initialIndex = 0, sortMode = 'added_at', photoIds } = route.params;
  const { width: SCREEN_W, height: SCREEN_H } = useWindowDimensions();
  const [photos, setPhotos] = useState([]);
  const [currentIndex, setCurrentIndex] = useState(initialIndex);
  const [showUI, setShowUI] = useState(true);
  const [isFavorite, setIsFavorite] = useState(false);
  const [isMuted, setIsMuted] = useState(true);
  const [isDeleting, setIsDeleting] = useState(false);
  const flatListRef = useRef(null);
  // 非同期の処理（削除の確認ダイアログのあとなど）からでも最新の値を読めるようにする
  const photosRef = useRef(photos);
  const currentIndexRef = useRef(currentIndex);
  const isDeletingRef = useRef(false);
  photosRef.current = photos;
  currentIndexRef.current = currentIndex;

  useEffect(() => {
    db.getPhotos(albumId, sortMode).then(all => {
      let data = all;
      if (photoIds) {
        const byId = new Map(all.map(p => [p.id, p]));
        data = photoIds.map(id => byId.get(id)).filter(Boolean);
      }
      setPhotos(data);
      if (data[initialIndex]) {
        setIsFavorite(data[initialIndex].is_favorite === 1);
      }
    });
  }, [albumId, sortMode, initialIndex, photoIds]);

  useEffect(() => {
    if (photos[currentIndex]) {
      setIsFavorite(photos[currentIndex].is_favorite === 1);
    }
    // Reset mute when navigating to any item
    setIsMuted(true);
  }, [currentIndex, photos]);

  const onViewableItemsChanged = useRef(({ viewableItems }) => {
    if (viewableItems[0] != null) {
      setCurrentIndex(viewableItems[0].index ?? 0);
    }
  }).current;

  const toggleUI = useCallback(() => setShowUI(v => !v), []);

  async function handleFavorite() {
    const photo = photos[currentIndex];
    if (!photo) return;
    const newVal = await db.toggleFavorite(photo.id);
    setIsFavorite(newVal);
    setPhotos(prev =>
      prev.map((p, i) => i === currentIndex ? { ...p, is_favorite: newVal ? 1 : 0 } : p)
    );
  }

  function handleDelete() {
    if (isDeletingRef.current) return;
    // 削除するのは、ボタンを押した時に表示していたもの（idで覚えておく）
    const photo = photosRef.current[currentIndexRef.current];
    if (!photo) return;
    showAlert('削除', 'この写真・動画を削除しますか？', [
      {
        text: '削除',
        style: 'destructive',
        onPress: async () => {
          if (isDeletingRef.current) return;
          isDeletingRef.current = true;
          setIsDeleting(true);
          try {
            await db.deletePhotos([photo.id]);
            // 待っている間に一覧や表示位置が変わっていることがあるので、最新の値から計算し直す
            const latest = photosRef.current;
            const removedIdx = latest.findIndex(p => p.id === photo.id);
            if (removedIdx === -1) return;
            const newPhotos = latest.filter(p => p.id !== photo.id);
            if (newPhotos.length === 0) {
              navigation.goBack();
              return;
            }
            const cur = currentIndexRef.current;
            const shifted = removedIdx < cur ? cur - 1 : cur;
            const newIndex = Math.max(0, Math.min(shifted, newPhotos.length - 1));
            photosRef.current = newPhotos;
            currentIndexRef.current = newIndex;
            setPhotos(newPhotos);
            setCurrentIndex(newIndex);
            requestAnimationFrame(() => {
              // 画面を閉じた後や、一覧がさらに変わった後は何もしない
              const len = photosRef.current.length;
              if (!flatListRef.current || newIndex >= len) return;
              flatListRef.current.scrollToIndex({ index: newIndex, animated: false });
            });
          } catch (e) {
            showAlert('エラー', `削除に失敗しました。\n${e?.message ?? String(e)}`);
          } finally {
            isDeletingRef.current = false;
            setIsDeleting(false);
          }
        },
      },
      { text: 'キャンセル', style: 'cancel' },
    ]);
  }

  async function handleShare() {
    const photo = photos[currentIndex];
    if (!photo) return;
    const available = await Sharing.isAvailableAsync();
    if (!available) {
      showAlert('このデバイスでは共有できません。');
      return;
    }
    await Sharing.shareAsync(photo.uri);
  }

  if (photos.length === 0) return null;

  const currentPhoto = photos[currentIndex];
  const isCurrentVideo = currentPhoto?.media_type === 'video';

  return (
    <View style={styles.container}>
      <StatusBar hidden={!showUI} animated />

      <FlatList
        key={SCREEN_W}
        ref={flatListRef}
        data={photos}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        keyExtractor={p => p.id}
        // 標準設定（windowSize 21）だと前後10ページずつ、動画プレイヤーと元サイズの画像を
        // 持ち続けてメモリを圧迫する。表示中＋前後1ページだけにする
        windowSize={3}
        initialNumToRender={1}
        maxToRenderPerBatch={2}
        removeClippedSubviews
        extraData={`${currentIndex}-${isMuted}`}
        renderItem={({ item, index }) => {
          if (item.media_type === 'video') {
            return (
              <VideoPage
                photo={item}
                isActive={index === currentIndex}
                isMuted={isMuted}
                onTap={toggleUI}
                pageW={SCREEN_W}
                pageH={SCREEN_H}
              />
            );
          }
          return <PhotoPage photo={item} onTap={toggleUI} pageW={SCREEN_W} pageH={SCREEN_H} />;
        }}
        getItemLayout={(_, index) => ({ length: SCREEN_W, offset: SCREEN_W * index, index })}
        initialScrollIndex={currentIndex}
        onViewableItemsChanged={onViewableItemsChanged}
        viewabilityConfig={{ itemVisiblePercentThreshold: 50 }}
        decelerationRate="fast"
      />

      {showUI && (
        <>
          <View style={styles.header}>
            <TouchableOpacity onPress={() => navigation.goBack()} style={styles.headerBtn}>
              <Ionicons name="chevron-back" size={28} color="#EBEBF5" />
            </TouchableOpacity>
            <Text style={styles.counter}>{currentIndex + 1} / {photos.length}</Text>
            <View style={styles.headerRight}>
              {isCurrentVideo && (
                <TouchableOpacity
                  style={styles.headerBtn}
                  onPress={() => setIsMuted(v => !v)}
                  activeOpacity={0.6}
                >
                  <Ionicons
                    name={isMuted ? 'volume-mute' : 'volume-high'}
                    size={24}
                    color="#EBEBF5"
                  />
                </TouchableOpacity>
              )}
              <TouchableOpacity onPress={handleShare} style={styles.headerBtn} activeOpacity={0.6}>
                <Ionicons name="share-outline" size={26} color="#EBEBF5" />
              </TouchableOpacity>
            </View>
          </View>

          {!isCurrentVideo && (
            <View style={styles.footer}>
              <TouchableOpacity style={styles.footerBtn} onPress={handleFavorite} activeOpacity={0.6}>
                <Ionicons
                  name={isFavorite ? 'heart' : 'heart-outline'}
                  size={28}
                  color={isFavorite ? '#FF453A' : '#EBEBF5'}
                />
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.footerBtn, isDeleting && { opacity: 0.3 }]}
                onPress={handleDelete}
                disabled={isDeleting}
                activeOpacity={0.6}
              >
                <Ionicons name="trash-outline" size={26} color="#FF453A" />
              </TouchableOpacity>
            </View>
          )}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  page: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  header: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 56,
    paddingHorizontal: 8,
    paddingBottom: 12,
    backgroundColor: 'rgba(0,0,0,0.5)',
  },
  headerBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerRight: { flexDirection: 'row', alignItems: 'center' },
  counter: { color: '#EBEBF5', fontSize: 15, fontWeight: '500' },
  footer: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    justifyContent: 'space-around',
    paddingTop: 20,
    paddingBottom: 44,
    backgroundColor: 'rgba(0,0,0,0.5)',
  },
  footerBtn: {
    width: 64,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  brokenPage: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    padding: 32,
  },
  brokenText: { color: '#8E8E93', fontSize: 16, fontWeight: '500' },
  brokenHint: { color: '#636366', fontSize: 13, textAlign: 'center' },
});
