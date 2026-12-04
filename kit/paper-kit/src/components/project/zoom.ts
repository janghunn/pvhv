class PaperZoom extends HTMLElement {
  #wide = matchMedia('(min-width: 64rem)')
  #frame = this.querySelector<HTMLElement>('.pk-figure-frame')!
  #button = this.querySelector<HTMLButtonElement>('.pk-zoom-button')!
  #zoomLabel = this.#button.textContent!

  connectedCallback() {
    this.#frame.style.setProperty('--pk-zoom-width', this.dataset.width + 'px')
    this.#button.hidden = false
    this.#button.addEventListener('click', this.#toggle)
    this.#wide.addEventListener('change', this.#fitWide)
    this.#setZoom(false)
  }

  disconnectedCallback() {
    this.#button.removeEventListener('click', this.#toggle)
    this.#wide.removeEventListener('change', this.#fitWide)
  }

  #toggle = () => {
    this.#setZoom(!this.#wide.matches && this.#button.getAttribute('aria-pressed') !== 'true')
  }

  #fitWide = () => {
    if (this.#wide.matches) this.#setZoom(false)
  }

  #setZoom(zoomed: boolean) {
    this.#button.setAttribute('aria-pressed', String(zoomed))
    this.#button.textContent = zoomed ? this.dataset.fit! : this.#zoomLabel
    if (zoomed) {
      this.#frame.setAttribute('role', 'region')
      this.#frame.tabIndex = 0
      this.#frame.setAttribute('aria-label', this.dataset.region!)
    } else {
      this.#frame.removeAttribute('role')
      this.#frame.removeAttribute('tabindex')
      this.#frame.removeAttribute('aria-label')
      this.#frame.scrollLeft = 0
    }
  }
}

customElements.define('pk-zoom', PaperZoom)
