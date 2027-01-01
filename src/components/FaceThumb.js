// 顔の切り抜き。画像はメモリの中だけに置く（ディスクには保存しない）。
// cache（Map）を渡すと、一覧をスクロールして戻った時に切り抜き直さない
import React, { useEffect, useState } from 'react';
import { Image, View } from 'react-native';
import * as FacePrint from '../../modules/face-print';
import { logWarn } from '../utils/log';

export default function FaceThumb({ face, size, cache }) {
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
        .catch(e => logWarn('[People] 顔を切り抜けませんでした', e));
    }
    return () => { alive = false; };
  }, [face, cache]);

  const style = { width: size, height: size, borderRadius: 8, backgroundColor: '#3A3A3C' };
  return uri ? <Image source={{ uri }} style={style} /> : <View style={style} />;
}
