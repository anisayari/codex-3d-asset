// Three.js meshes may share geometries, materials and texture references.
export function disposeModel(root) {
  const resources = new Set();
  root.traverse((node) => {
    if (node.geometry) resources.add(node.geometry);
    if (node.skeleton) resources.add(node.skeleton);
    const materials = Array.isArray(node.material) ? node.material : [node.material];
    for (const material of materials) {
      if (!material) continue;
      resources.add(material);
      for (const value of Object.values(material)) {
        if (value?.isTexture) resources.add(value);
      }
    }
  });
  for (const resource of resources) resource.dispose?.();
}

export function createModelSession() {
  let generation = 0;
  return async (load, show, fail) => {
    const current = ++generation;
    try {
      const root = await load();
      if (current === generation) show(root);
      else disposeModel(root);
    } catch (error) {
      if (current === generation) fail(error);
    }
  };
}
