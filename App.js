import { useRef, useEffect, useState } from 'react';
import { View, StyleSheet } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import LockView from './src/screens/LockView';
import AlbumListView from './src/screens/AlbumListView';
import AlbumDetailView from './src/screens/AlbumDetailView';
import PhotoViewerView from './src/screens/PhotoViewerView';
import SettingsView from './src/screens/SettingsView';
import TrashView from './src/screens/TrashView';
import LicenseView from './src/screens/LicenseView';
import * as db from './src/utils/db';
import { clearLeftoverTempFiles } from './src/utils/tempFiles';
import { beginUnlock, finishUnlock, isProgressRunning, useAppLock } from './src/utils/appLock';
import * as PrivacyGuard from './modules/privacy-guard';
import { logWarn } from './src/utils/log';

const Stack = createNativeStackNavigator();

// 解除するまでロック画面の裏に置く、何もない画面
const StartView = () => null;

export default function App() {
  // 裏の画面。id が変わるたびに、すべての画面を破棄して作り直す（切り替えの動きも出ない）。
  // home が true なら、アルバム一覧から始める
  const [screens, setScreens] = useState({ id: 0, home: false });
  const { phase, locked, lockScreenVisible, activeCount } = useAppLock();

  // Silent, best-effort trash cleanup. Fire-and-forget so it never delays the
  // launch sequence or foreground resume — errors are swallowed intentionally.
  useEffect(() => {
    db.purgeExpiredTrash().catch(() => {});
    clearLeftoverTempFiles().catch(() => {});
    db.removeWipedPhotos().catch(() => {}); // 前回の全データの消去で、消し切れなかった写真
  }, []);

  const prevPhase = useRef(phase);
  useEffect(() => {
    if (phase === 'active' && prevPhase.current !== 'active') {
      db.purgeExpiredTrash().catch(() => {});
    }
    prevPhase.current = phase;
  }, [phase]);

  // 起動画面は通常は自動で外れるが、アプリが動いたまま読み込み直すと（開発用アプリで QR コードから開いた時など）、
  // 古い方の後始末が新しい画面の監視まで消してしまい、残ることがある。そのため自分でも外す。
  // すでに外れていれば何も起きない。起動直後は必ずロック中なので、外れて見えるのはロック画面だけ。
  // 最初の画面が反映されてから外すため、2フレーム待つ
  useEffect(() => {
    let raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(() => {
        try {
          SplashScreen.hide();
        } catch (e) {
          logWarn('[Splash] 起動画面を外せませんでした', e);
        }
      });
    });
    return () => cancelAnimationFrame(raf);
  }, []);

  // background から戻った時、ネイティブの目隠し（modules/privacy-guard）は、ロック画面が出るまで外れない。
  // ロック画面が画面に反映されてから伝えるため、2フレーム待つ
  useEffect(() => {
    if (phase !== 'active') return;
    let raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(() => PrivacyGuard.release());
    });
    return () => cancelAnimationFrame(raf);
  }, [phase, activeCount]);

  function handleAuthenticated({ canResume = false } = {}) {
    if (!beginUnlock()) return;
    // 取り込みなどの処理中なら元の画面のままにする（ホームに戻すと進み具合の表示が消える）
    if (canResume && isProgressRunning()) {
      finishUnlock();
      return;
    }
    // 先にロック画面の裏でアルバム一覧に切り替える。ロック画面は下の useEffect で外す
    setScreens(s => ({ id: s.id + 1, home: true }));
  }

  // 前の画面が一瞬でも見えないよう、切り替えた画面が反映されてからロック画面を外す（2フレーム待つ）
  useEffect(() => {
    if (!screens.home) return;
    let raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(() => finishUnlock());
    });
    return () => cancelAnimationFrame(raf);
  }, [screens]);

  // 全データの消去を始める時に、アルバムや写真を出していた画面をすべて捨てる
  function handleWipeStart() {
    setScreens(s => ({ id: s.id + 1, home: false }));
  }

  return (
    <SafeAreaProvider>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <NavigationContainer key={screens.id}>
          <StatusBar style="light" />
          <Stack.Navigator
            initialRouteName={screens.home ? 'AlbumList' : 'Start'}
            screenOptions={{
              headerStyle: { backgroundColor: '#1C1C1E' },
              headerTintColor: '#EBEBF5',
              headerTitleStyle: { fontWeight: '600', fontSize: 17, color: '#EBEBF5' },
              contentStyle: { backgroundColor: '#1C1C1E' },
              animation: 'fade',
            }}
          >
            <Stack.Screen name="Start" component={StartView} options={{ headerShown: false }} />
            <Stack.Screen name="Lock" component={LockView} options={{ headerShown: false }} />
            <Stack.Screen name="AlbumList" component={AlbumListView} options={{ title: 'アルバム', headerBackVisible: false }} />
            <Stack.Screen name="AlbumDetail" component={AlbumDetailView} options={{ title: 'アルバム' }} />
            <Stack.Screen name="PhotoViewer" component={PhotoViewerView} options={{ headerShown: false }} />
            <Stack.Screen name="Settings" component={SettingsView} options={{ title: '設定' }} />
            <Stack.Screen name="License" component={LicenseView} options={{ title: 'ライセンス' }} />
            <Stack.Screen name="Trash" component={TrashView} options={{ title: '削除済み' }} />
          </Stack.Navigator>
        </NavigationContainer>

        {/* Privacy screen */}
        {(locked || phase !== 'active') && <View style={styles.overlay} pointerEvents="none" />}

        {/* Lock overlay */}
        {lockScreenVisible && (
          <View style={styles.overlay}>
            <LockView
              onAuthenticated={handleAuthenticated}
              onWipeStart={handleWipeStart}
              route={{}}
              navigation={null}
            />
          </View>
        )}
      </GestureHandlerRootView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: '#1C1C1E',
  },
});
