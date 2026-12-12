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
  const select = async (load, show, fail) => {
    const current = ++generation;
    try {
      const root = await load();
      if (current === generation) show(root);
      else disposeModel(root);
    } catch (error) {
      if (current === generation) fail(error);
    }
  };
  select.cancel = () => { generation++; };
  return select;
}

// A direct link that has never been in the generated catalog remains valid.
// A previously listed file that disappears must release the displayed model.
export function reconcileCatalog(previous, next, selection) {
  const prior = previous.find(asset => asset.modelPath === selection);
  const selected = next.find(asset => asset.modelPath === selection);
  const same = (left, right) => left?.modelPath === right.modelPath &&
    left.modifiedAt === right.modifiedAt && left.sizeBytes === right.sizeBytes;
  return {
    path: (!selection || (prior && !selected)) ? next[0]?.modelPath || "" : selection,
    reload: Boolean(selected && !same(prior, selected)),
    changed: previous.length !== next.length || next.some((asset, index) => !same(previous[index], asset)),
  };
}
