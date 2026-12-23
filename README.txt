JSK Creation - new storefront (v1)

Files: index.html, app.js, plus the image files next to them (logo-mark.png, logo-full.png,
favicon.ico and favicon-*.png, apple-touch-icon.png, banner-*.webp). Upload the whole folder to any
static host: Cloudflare Pages, GitHub Pages, Netlify.
Not included on purpose: warehouse.html and the Warehouse script (it stays on its own page), and
about.html (not ported yet).

Uses the SAME Firebase project and data:
- reads   collection "jsk-creation": docs "items", "categories", "preBookingOn", "itemthumb_<id>", "itemimg_<id>"
- writes  collection "orders" (same format the old site and the Warehouse already use)

The Warehouse does not change. Keep using it to add/edit items and to bill orders.

What v1 has: categories, search, sort, Load More (adds cards, never rebuilds), product page
with pack/size/colour prices, sale prices, tags (New, Trending, Pre-Order, Out of Stock),
cart (saved on the device), checkout, order email through the existing worker.

Not in v1 yet (from the old site): mega menu, pre-booking section, wishlist, ratings, cart drawer.
Tell me which of these you want and I will add them.

Speed: product pictures are loaded only when they come on screen, and cached on the device.
Full-size photos load only on the product page.
