// 開発用（__DEV__ の時だけ使う）：アルバムの中の顔を調べ、人物ごとに分けた結果を見る画面。
// 本番の画面ではない。顔の切り抜きはメモリの中だけに置き、閉じると消える。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  Modal,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as db from '../utils/db';
import * as FacePrint from '../../modules/face-print';
import {
  groupFaces,
  MAX_FACES,
  PEOPLE_THRESHOLD,
  PEOPLE_THRESHOLD_MAX,
  PEOPLE_THRESHOLD_MIN,
  prepareFaces,
  scanAlbumFaces,
} from '../utils/people';
import DevSlider from './DevSlider';
import ModalPrivacyCover, { useModalPrivacy } from './ModalPrivacyCover';

const FACE_SIZE = 72;
const GAP = 6;
const SELF_TEST_OK = 0.98;

const errorText = e => e?.message ?? String(e);

function Face({ face, cache }) {
  const [uri, setUri] = useState(cache.get(face.id) ?? null);

  useEffect(() => {
    let alive = true;
    const cached = cache.get(face.id) ?? null;
    setUri(cached);
    if (!cached) {
      FacePrint.cropFace(face.imageUri, face.box)
        .then(result => {
          cache.set(face.id, result);
          if (alive) setUri(result);
        })
        .catch(e => console.warn('[People]', '顔を切り抜けませんでした', errorText(e)));
    }
    return () => { alive = false; };
  }, [face, cache]);

  return (
    <View style={styles.face}>
      {uri ? <Image source={{ uri }} style={styles.faceImage} /> : <View style={styles.faceImage} />}
      <Text style={styles.faceInfo}>
        {face.quality == null ? '-' : face.quality.toFixed(2)} ・ {Math.round(face.faceWidth)}px
      </Text>
    </View>
  );
}

export default function PeopleDevModal({ albumId, onClose }) {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  // アプリを離れたら閉じる。調べ終わった分は保存されているので、次は続きから
  const { hidden, covered } = useModalPrivacy(true, onClose);

  const [selfTest, setSelfTest] = useState('自己診断：確認中…');
  const [progress, setProgress] = useState(null);
  const [status, setStatus] = useState('準備中…');
  const [prepared, setPrepared] = useState(null);
  const [summary, setSummary] = useState(null);
  const [slider, setSlider] = useState(PEOPLE_THRESHOLD);
  const [threshold, setThreshold] = useState(PEOPLE_THRESHOLD);
  const cache = useRef(new Map()).current;

  useEffect(() => {
    let cancelled = false;
    const isCancelled = () => cancelled;

    async function run() {
      if (!FacePrint.isAvailable) {
        setSelfTest('自己診断：できません');
        setStatus('このアプリには人物の機能が入っていません（Glimpse Dev を作り直してください）');
        return;
      }
      try {
        const r = await FacePrint.selfTest();
        if (cancelled) return;
        const result = r.similarity >= SELF_TEST_OK ? '正常' : '異常（0.98 未満）';
        setSelfTest(`自己診断：${r.similarity.toFixed(4)} ${result} ・ モデルの読み込み ${Math.round(r.modelLoadMs)}ms`);
      } catch (e) {
        // モデルが動かなければ、写真を調べても全部失敗する
        if (cancelled) return;
        setSelfTest(`自己診断：失敗 ${errorText(e)}`);
        setStatus('モデルが動かないため、中止しました');
        return;
      }

      setStatus('顔を調べています…');
      const scan = await scanAlbumFaces(albumId, { isCancelled, onProgress: p => { if (!cancelled) setProgress(p); } });
      if (cancelled) return;

      setStatus('人物ごとに分けています…');
      const { faces, counts } = await db.getAlbumFaces(albumId, FacePrint.MODEL_VERSION);
      const used = faces.slice(0, MAX_FACES);
      const result = await prepareFaces(used, isCancelled);
      if (cancelled || !result) return;
      setSummary({ ...counts, failed: scan.failed, omitted: faces.length - used.length });
      setPrepared(result);
      setStatus(null);
    }

    run().catch(e => {
      console.warn('[People]', errorText(e));
      if (!cancelled) setStatus(`失敗しました：${errorText(e)}`);
    });
    return () => { cancelled = true; };
  }, [albumId]);

  // スライダーを動かしている間、1目盛りごとに分け直さない
  useEffect(() => {
    const timer = setTimeout(() => setThreshold(slider), 80);
    return () => clearTimeout(timer);
  }, [slider]);

  const result = useMemo(() => (prepared ? groupFaces(prepared, threshold) : null), [prepared, threshold]);

  const columns = Math.max(1, Math.floor((width - insets.left - insets.right - 32 + GAP) / (FACE_SIZE + GAP)));
  const rows = useMemo(() => {
    if (!result) return [];
    const list = [];
    const push = (key, label, members) => {
      list.push({ key, label });
      for (let i = 0; i < members.length; i += columns) {
        list.push({ key: `${key}-${i}`, faces: members.slice(i, i + columns).map(m => prepared.faces[m]) });
      }
    };
    result.groups.forEach((g, i) => push(`g${i}`, `グループ${i + 1} ・ ${g.length}枚`, g));
    if (result.rest.length > 0) push('rest', `未分類 ・ ${result.rest.length}枚`, result.rest);
    return list;
  }, [result, prepared, columns]);

  return (
    <Modal visible={!hidden} animationType={covered ? 'none' : 'slide'} onRequestClose={onClose}>
      <View
        style={[styles.container, { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right }]}
      >
        <View style={styles.header}>
          <Text style={styles.title}>[開発] 人物を試す</Text>
          <TouchableOpacity onPress={onClose} style={styles.close}>
            <Text style={styles.closeText}>閉じる</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.info}>
          <Text style={styles.infoText}>{selfTest}</Text>
          {progress && (
            <Text style={styles.infoText}>
              {progress.total === 0
                ? '新しく調べる写真はありません（保存済みの結果を使います）'
                : `${progress.current}/${progress.total}枚${progress.averageMs == null ? '' : ` ・ 1枚あたり ${Math.round(progress.averageMs)}ms`}`}
            </Text>
          )}
          {summary && result && (
            <Text style={styles.infoText}>
              {`${result.groups.length}グループ ・ 顔 ${prepared.faces.length} ・ 未分類 ${result.rest.length}\n`}
              {`顔なし ${summary.withoutFaces}枚 ・ 調べられない ${summary.unscanned}枚（うち今回の失敗 ${summary.failed}枚）`}
              {summary.omitted > 0 ? `\n顔が多いため ${summary.omitted}件を省きました` : ''}
            </Text>
          )}
          {status && (
            <View style={styles.status}>
              {FacePrint.isAvailable && status.endsWith('…') && <ActivityIndicator color="#EBEBF5" />}
              <Text style={styles.statusText}>{status}</Text>
            </View>
          )}
          {prepared && (
            <DevSlider
              label="[開発] 基準"
              value={slider}
              min={PEOPLE_THRESHOLD_MIN}
              max={PEOPLE_THRESHOLD_MAX}
              step={0.01}
              onChange={setSlider}
            />
          )}
        </View>

        <FlatList
          data={rows}
          keyExtractor={item => item.key}
          contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: insets.bottom + 24 }}
          windowSize={5}
          renderItem={({ item }) =>
            item.label ? (
              <Text style={styles.section}>{item.label}</Text>
            ) : (
              <View style={styles.row}>
                {item.faces.map(face => <Face key={face.id} face={face} cache={cache} />)}
              </View>
            )
          }
        />
      </View>
      <ModalPrivacyCover covered={covered} />
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#1C1C1E' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16 },
  title: { color: '#EBEBF5', fontSize: 17, fontWeight: '600' },
  close: { height: 44, justifyContent: 'center' },
  closeText: { color: '#EBEBF5', fontSize: 16 },
  info: { paddingHorizontal: 16, paddingBottom: 8, gap: 6 },
  infoText: { color: '#8E8E93', fontSize: 12, lineHeight: 17, fontVariant: ['tabular-nums'] },
  status: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  statusText: { flexShrink: 1, color: '#EBEBF5', fontSize: 14 },
  section: { color: '#EBEBF5', fontSize: 14, fontWeight: '600', paddingTop: 16, paddingBottom: 8 },
  row: { flexDirection: 'row', gap: GAP, marginBottom: GAP },
  face: { width: FACE_SIZE },
  faceImage: { width: FACE_SIZE, height: FACE_SIZE, borderRadius: 8, backgroundColor: '#2C2C2E' },
  faceInfo: { color: '#8E8E93', fontSize: 9, textAlign: 'center', marginTop: 2 },
});
