import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import "./heroCarousel";

const SLIDE_COUNT = 3;

/** Mirrors the homepage carousel markup with inline layout instead of Tailwind. */
function carouselMarkup(scrollBehavior: "smooth" | "auto" = "smooth"): string {
	const slides = Array.from(
		{ length: SLIDE_COUNT },
		(_, index) =>
			`<div data-hero-slide data-slide-index="${index}" style="flex: none; width: 100%; height: 40px;">Slide ${index + 1}</div>`,
	).join("");
	const dots = Array.from(
		{ length: SLIDE_COUNT },
		(_, index) =>
			`<button type="button" data-hero-dot data-slide-target="${index}" aria-label="Go to slide ${index + 1}"></button>`,
	).join("");
	return `
		<hero-carousel style="position: relative; display: block;">
			<div data-hero-track style="display: flex; overflow-x: auto; width: 300px; scroll-behavior: ${scrollBehavior};">${slides}</div>
			<button type="button" aria-label="Previous slide" data-hero-prev>Prev</button>
			<button type="button" aria-label="Next slide" data-hero-next>Next</button>
			<div data-hero-dots>${dots}</div>
		</hero-carousel>`;
}

let container: HTMLElement;

/** Replaces IntersectionObserver so tests deliver slide reports by hand. */
function stubObserver(): (index: number) => void {
	let report: (index: number) => void = () => {};
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(callback: IntersectionObserverCallback) {
				report = (index) =>
					callback(
						[
							{
								isIntersecting: true,
								intersectionRatio: 1,
								target: container.querySelector(
									`[data-slide-index="${index}"]`,
								),
							} as unknown as IntersectionObserverEntry,
						],
						this as unknown as IntersectionObserver,
					);
			}
			observe() {}
			disconnect() {}
		},
	);
	return (index) => report(index);
}

/** Records scroll requests without moving the track, so its position stays put. */
function holdScroll() {
	return vi.spyOn(trackOf(), "scrollTo").mockImplementation(() => {});
}

function slideOffset(index: number): number | undefined {
	return container.querySelector<HTMLElement>(`[data-slide-index="${index}"]`)
		?.offsetLeft;
}

/** Replaces the page content the way a ClientRouter swap does. */
function navigate(markup: string) {
	container.innerHTML = markup;
}

function trackOf(): HTMLElement {
	const track = container.querySelector<HTMLElement>("[data-hero-track]");
	if (!track) throw new Error("carousel track missing");
	return track;
}

function button(label: string): HTMLButtonElement {
	const element = container.querySelector<HTMLButtonElement>(
		`button[aria-label="${label}"]`,
	);
	if (!element) throw new Error(`button ${label} missing`);
	return element;
}

function activeDot(): string | null {
	return (
		container
			.querySelector<HTMLElement>('[data-hero-dot][aria-current="true"]')
			?.getAttribute("data-slide-target") ?? null
	);
}

beforeEach(() => {
	container = document.createElement("div");
	document.body.append(container);
});

afterEach(() => {
	container.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("hero carousel lifecycle", () => {
	test("controls keep working after navigating away and back home", async () => {
		navigate(carouselMarkup());
		expect(activeDot()).toBe("0");

		navigate("<p>Series page</p>");
		navigate(carouselMarkup());

		expect(activeDot()).toBe("0");
		button("Next slide").click();
		await expect.poll(() => trackOf().scrollLeft).toBeGreaterThan(0);
		await expect.poll(activeDot).toBe("1");

		button("Go to slide 3").click();
		await expect.poll(activeDot).toBe("2");

		button("Previous slide").click();
		await expect.poll(activeDot).toBe("1");
	});

	test("rapid clicks advance one slide each", async () => {
		navigate(carouselMarkup());

		button("Next slide").click();
		button("Next slide").click();

		await expect.poll(activeDot).toBe("2");
		await expect
			.poll(() => trackOf().scrollLeft)
			.toBe(trackOf().scrollWidth - trackOf().clientWidth);
	});

	test("slides passed mid-scroll do not reset where the next click goes", () => {
		const report = stubObserver();
		navigate(carouselMarkup());
		const scrollTo = holdScroll();

		button("Go to slide 3").click();
		report(1); // the smooth scroll to slide 3 passes slide 2
		expect(activeDot()).toBe("2");

		button("Previous slide").click();
		expect(scrollTo).toHaveBeenLastCalledWith({ left: slideOffset(1) });

		report(1); // arriving at the target hands control back to the observer
		report(0); // a later swipe is tracked again
		expect(activeDot()).toBe("0");
	});

	test("re-clicking the slide being scrolled to keeps it as the target", () => {
		const report = stubObserver();
		navigate(carouselMarkup());
		const scrollTo = holdScroll();

		button("Go to slide 3").click();
		button("Go to slide 3").click();
		report(1);
		expect(activeDot()).toBe("2");

		button("Previous slide").click();
		expect(scrollTo).toHaveBeenLastCalledWith({ left: slideOffset(1) });
	});

	test("an interrupted scroll re-syncs the active slide from the track", () => {
		stubObserver();
		navigate(carouselMarkup());
		const scrollTo = holdScroll();

		button("Go to slide 3").click();
		expect(activeDot()).toBe("2");
		// The user grabs the track before it moves past the first slide.
		trackOf().dispatchEvent(new Event("pointerdown"));
		expect(activeDot()).toBe("0");

		button("Next slide").click();
		expect(scrollTo).toHaveBeenLastCalledWith({ left: slideOffset(1) });
	});

	test("repeated navigation does not stack handlers or observers", () => {
		const observe = vi.spyOn(IntersectionObserver.prototype, "observe");
		const disconnect = vi.spyOn(IntersectionObserver.prototype, "disconnect");

		for (let visit = 0; visit < 3; visit++) {
			navigate(carouselMarkup());
			navigate("<p>Elsewhere</p>");
		}
		expect(observe).toHaveBeenCalledTimes(3 * SLIDE_COUNT);
		expect(disconnect).toHaveBeenCalledTimes(3);

		navigate(carouselMarkup());
		const carousel = container.querySelector("hero-carousel");
		if (!carousel) throw new Error("carousel missing");
		const next = button("Next slide");
		const scrollTo = vi.spyOn(trackOf(), "scrollTo");

		// A detached carousel keeps no live handlers...
		carousel.remove();
		next.click();
		expect(scrollTo).not.toHaveBeenCalled();

		// ...and re-inserting the same element mounts it exactly once.
		container.append(carousel);
		next.click();
		expect(scrollTo).toHaveBeenCalledTimes(1);
	});

	test("jumps instantly when the track opts out of smooth scrolling", () => {
		// motion-reduce:scroll-auto sets this under prefers-reduced-motion.
		navigate(carouselMarkup("auto"));

		button("Next slide").click();

		expect(trackOf().scrollLeft).toBeGreaterThan(0);
	});
});
