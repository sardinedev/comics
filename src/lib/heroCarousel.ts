/**
 * Homepage hero carousel behaviour, as the `<hero-carousel>` custom element.
 *
 * The layout uses Astro's ClientRouter, so bundled scripts run once per full
 * document load while the carousel markup is replaced on every navigation.
 * A custom element ties setup and teardown to the markup itself: the browser
 * calls `connectedCallback` whenever a carousel enters the page (first load or
 * a navigation back home) and `disconnectedCallback` when it is swapped out,
 * so no listeners or observers outlive the page they belong to.
 *
 * Scrolling defers to the track's CSS `scroll-behavior` (smooth, or instant
 * under `prefers-reduced-motion`).
 */

function initHeroCarousel(root: HTMLElement): () => void {
	const track = root.querySelector<HTMLElement>("[data-hero-track]");
	const slides = Array.from(
		root.querySelectorAll<HTMLElement>("[data-hero-slide]"),
	);
	const dots = Array.from(
		root.querySelectorAll<HTMLButtonElement>("[data-hero-dot]"),
	);
	const prev = root.querySelector<HTMLButtonElement>("[data-hero-prev]");
	const next = root.querySelector<HTMLButtonElement>("[data-hero-next]");
	if (!track || slides.length === 0) return () => {};

	const listeners = new AbortController();
	const { signal } = listeners;

	let current = 0;
	const setActive = (index: number) => {
		current = index;
		dots.forEach((dot, i) => {
			if (i === index) {
				dot.setAttribute("aria-current", "true");
			} else {
				dot.removeAttribute("aria-current");
			}
		});
	};
	setActive(0);

	// Slide a control click is scrolling to. Until it arrives, the observer's
	// reports for slides scrolled past are ignored so further clicks advance
	// from the target rather than from wherever the smooth scroll is.
	let pending: number | null = null;
	const scrollToSlide = (index: number) => {
		const slide = slides[index];
		if (!slide) return;
		// Re-clicking the slide already being scrolled to keeps that target.
		if (index !== current || pending !== null) pending = index;
		setActive(index);
		track.scrollTo({ left: slide.offsetLeft });
	};
	const nearestSlide = () => {
		let nearest = 0;
		slides.forEach((slide, index) => {
			const distance = Math.abs(slide.offsetLeft - track.scrollLeft);
			if (distance < Math.abs(slides[nearest].offsetLeft - track.scrollLeft)) {
				nearest = index;
			}
		});
		return nearest;
	};
	// A finished or user-interrupted scroll hands control back to the observer,
	// re-syncing from the track position in case no threshold was crossed.
	for (const type of ["scrollend", "pointerdown", "wheel"]) {
		track.addEventListener(
			type,
			() => {
				pending = null;
				setActive(nearestSlide());
			},
			{ signal, passive: true },
		);
	}

	for (const dot of dots) {
		dot.addEventListener(
			"click",
			() => scrollToSlide(Number(dot.dataset.slideTarget ?? "0")),
			{ signal },
		);
	}
	prev?.addEventListener(
		"click",
		() => scrollToSlide((current - 1 + slides.length) % slides.length),
		{ signal },
	);
	next?.addEventListener(
		"click",
		() => scrollToSlide((current + 1) % slides.length),
		{ signal },
	);

	const observer = new IntersectionObserver(
		(entries) => {
			for (const entry of entries) {
				if (!entry.isIntersecting || entry.intersectionRatio < 0.5) continue;
				const target = entry.target as HTMLElement;
				const index = Number(target.dataset.slideIndex ?? "0");
				if (pending !== null && index !== pending) continue;
				pending = null;
				setActive(index);
			}
		},
		{ root: track, threshold: [0.5, 0.75] },
	);
	for (const slide of slides) observer.observe(slide);

	return () => {
		listeners.abort();
		observer.disconnect();
	};
}

export class HeroCarousel extends HTMLElement {
	#cleanup: (() => void) | undefined;

	connectedCallback() {
		this.#cleanup?.();
		this.#cleanup = initHeroCarousel(this);
	}

	disconnectedCallback() {
		this.#cleanup?.();
		this.#cleanup = undefined;
	}
}

if (!customElements.get("hero-carousel")) {
	customElements.define("hero-carousel", HeroCarousel);
}
