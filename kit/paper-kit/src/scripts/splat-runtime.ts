import { PerspectiveCamera, Scene, WebGLRenderer } from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark'

export function resetOrbit(controls: OrbitControls) {
  const damping = controls.enableDamping
  controls.enableDamping = false
  try {
    // An undamped update clears the input deltas before resetting the camera.
    controls.update()
    controls.reset()
  } finally {
    controls.enableDamping = damping
  }
}

export function startSplatViewer(
  canvas: HTMLCanvasElement,
  context: WebGL2RenderingContext,
  url: string,
  signal: AbortSignal,
  progress: (percent: number) => void,
  onError: () => void,
  onMotion: (motion: 'idle' | 'moving') => void,
) {
  signal.throwIfAborted()
  const renderer = new WebGLRenderer({ canvas, context })
  const cleanup: (() => void)[] = [() => renderer.dispose()]
  signal.addEventListener('abort', () => {
    for (const dispose of cleanup.reverse()) dispose()
  }, { once: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))

  const scene = new Scene()
  const camera = new PerspectiveCamera(36, 1, 0.1, 100)
  camera.position.set(4.3, 3.9, 7.2)

  const controls = new OrbitControls(camera, canvas)
  cleanup.push(() => controls.dispose())
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const setDamping = () => { controls.enableDamping = !reduced.matches }
  setDamping()
  reduced.addEventListener('change', setDamping, { signal })
  controls.enablePan = false
  controls.minDistance = 3
  controls.maxDistance = 17
  controls.update()
  controls.saveState()

  // Render on demand: Spark asks for a frame when a sort or update lands, the controls when the camera moves.
  const spark = new SparkRenderer({ renderer, onDirty: () => schedule() })
  cleanup.push(() => {
    scene.remove(spark)
    spark.dispose()
  })
  scene.add(spark)

  const mesh = new SplatMesh({
    url,
    onProgress: event => {
      if (!signal.aborted && event.lengthComputable && event.total > 0) {
        progress(Math.round(event.loaded / event.total * 100))
      }
    },
  })
  // Spark owns asynchronous decoding. Dispose its buffers after decoding settles.
  const loaded = mesh.initialized.then(() => {
    signal.throwIfAborted()
    if (!mesh.numSplats) throw new Error('The scene has no splats')
    scene.add(mesh)
    schedule()
    return mesh.numSplats
  }).catch(error => {
    mesh.dispose()
    throw error
  })
  cleanup.push(() => {
    if (mesh.parent === scene) {
      scene.remove(mesh)
      mesh.dispose()
    }
  })

  const reset = () => resetOrbit(controls)
  const keys: Record<string, () => void> = {
    ArrowLeft: () => controls.rotateLeft(0.25),
    ArrowRight: () => controls.rotateLeft(-0.25),
    ArrowUp: () => controls.rotateUp(0.25),
    ArrowDown: () => controls.rotateUp(-0.25),
    '+': () => controls.dollyIn(0.87),
    '=': () => controls.dollyIn(0.87),
    '-': () => controls.dollyOut(0.87),
    Home: reset,
  }
  canvas.addEventListener('keydown', event => {
    if (!Object.hasOwn(keys, event.key)) return
    event.preventDefault()
    keys[event.key]()
    schedule()
  }, { signal })
  // update() fires 'change' while the camera moves, including the damped glide, so frames stop once it settles.
  controls.addEventListener('change', schedule)

  let frame = 0
  let visible = false
  function render() {
    frame = 0
    try {
      const changed = controls.update()
      renderer.render(scene, camera)
      // Spark keeps sorting true through readback and the worker reply, then calls onDirty.
      if (!changed && !frame && !spark.sorting) onMotion('idle')
    } catch {
      onError()
    }
  }
  function schedule() {
    if (!signal.aborted && !frame && visible && !document.hidden) {
      frame = requestAnimationFrame(render)
      onMotion('moving')
    }
  }
  function updateVisibility() {
    if (!visible || document.hidden) {
      cancelAnimationFrame(frame)
      frame = 0
    } else {
      schedule()
    }
  }
  // One callback can carry several entries (hidden then shown again); the last is the current state.
  const intersection = new IntersectionObserver(entries => {
    visible = entries[entries.length - 1].isIntersecting
    updateVisibility()
  })
  const size = new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect
    if (width > 0 && height > 0) {
      camera.aspect = width / height
      camera.updateProjectionMatrix()
      renderer.setSize(width, height, false)
      schedule()
    }
  })
  cleanup.push(() => {
    cancelAnimationFrame(frame)
    onMotion('idle')
    intersection.disconnect()
    size.disconnect()
  })
  intersection.observe(canvas)
  size.observe(canvas)
  document.addEventListener('visibilitychange', updateVisibility, { signal })
  return { loaded, reset }
}
