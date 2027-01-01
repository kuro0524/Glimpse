import { useRef, useEffect, useLayoutEffect, useState, useCallback } from 'react';
import { View, StyleSheet } from 'react-native';
import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';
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
import FakeView from './src/screens/FakeView';
import BackupRestoreView from './src/screens/BackupRestoreView';
import TrashView from './src/screens/TrashView';
import LicenseView from './src/screens/LicenseView';
import * as db from './src/utils/db';
import { clearLeftoverTempFiles } from './src/utils/tempFiles';
import { isProgressRunning, unlock, useAppLock } from './src/utils/appLock';
import * as PrivacyGuard from './modules/privacy-guard';

const Stack = createNativeStackNavigator();

export default function App() {
  const navigationRef = useNavigationContainerRef();
  const { phase, locked, lockScreenVisible, lockCount, activeCount } = useAppLock();
  // 'lock' | 'restore'
  const [lockOverlayContent, setLockOverlayContent] = useState('lock');

  // Silent, best-effort trash cleanup. Fire-and-forget so it never delays the
  // launch sequence or foreground resume — errors are swallowed intentionally.
  useEffect(() => {
    db.purgeExpiredTrash().catch(() => {});
    clearLeftoverTempFiles().catch(() => {});
  }, []);

  const prevPhase = useRef(phase);
  useEffect(() => {
    if (phase === 'active' && prevPhase.current !== 'active') {
      db.purgeExpiredTrash().catch(() => {});
    }
    prevPhase.current = phase;
  }, [phase]);

  // 離れて戻った時は、復元画面を開いていてもロック画面に戻す
  useLayoutEffect(() => {
    if (lockCount > 0) setLockOverlayContent('lock');
  }, [lockCount]);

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
          console.warn('[Splash] 起動画面を外せませんでした', e?.message ?? String(e));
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
    if (!unlock()) return;
    setLockOverlayContent('lock');
    // 取り込みなどの処理中なら元の画面のままにする（ホームに戻すと進み具合の表示が消える）
    if (canResume && isProgressRunning()) return;
    if (navigationRef.isReady()) {
      navigationRef.reset({ index: 0, routes: [{ name: 'AlbumList' }] });
    }
  }

  const handleRestoreComplete = useCallback(() => {
    // After restore, recovery key is in SecureStore but no passcode.
    // LockView will detect this and show SETUP phase.
    setLockOverlayContent('lock');
  }, []);

  return (
    <SafeAreaProvider>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <NavigationContainer ref={navigationRef}>
          <StatusBar style="light" />
          <Stack.Navigator
            initialRouteName="Lock"
            screenOptions={{
              headerStyle: { backgroundColor: '#1C1C1E' },
              headerTintColor: '#EBEBF5',
              headerTitleStyle: { fontWeight: '600', fontSize: 17, color: '#EBEBF5' },
              contentStyle: { backgroundColor: '#1C1C1E' },
              animation: 'fade',
            }}
          >
            <Stack.Screen name="Lock" component={LockView} options={{ headerShown: false }} />
            <Stack.Screen name="AlbumList" component={AlbumListView} options={{ title: 'アルバム', headerBackVisible: false }} />
            <Stack.Screen name="AlbumDetail" component={AlbumDetailView} options={{ title: 'アルバム' }} />
            <Stack.Screen name="PhotoViewer" component={PhotoViewerView} options={{ headerShown: false }} />
            <Stack.Screen name="Settings" component={SettingsView} options={{ title: '設定' }} />
            <Stack.Screen name="License" component={LicenseView} options={{ title: 'ライセンス' }} />
            <Stack.Screen name="Trash" component={TrashView} options={{ title: '削除済み' }} />
            <Stack.Screen name="Fake" component={FakeView} options={{ headerShown: false, gestureEnabled: false }} />
            <Stack.Screen
              name="BackupRestore"
              component={BackupRestoreView}
              options={{ headerShown: false }}
            />
          </Stack.Navigator>
        </NavigationContainer>

        {/* Privacy screen */}
        {(locked || phase !== 'active') && <View style={styles.overlay} pointerEvents="none" />}

        {/* Lock overlay */}
        {lockScreenVisible && (
          <View style={styles.overlay}>
            {lockOverlayContent === 'restore' ? (
              <BackupRestoreView
                mode="restore"
                onRestoreComplete={handleRestoreComplete}
                onGoBack={() => setLockOverlayContent('lock')}
                navigation={null}
                route={null}
              />
            ) : (
              <LockView
                onAuthenticated={handleAuthenticated}
                onNavigateRestore={() => setLockOverlayContent('restore')}
                route={{}}
                navigation={null}
              />
            )}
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
