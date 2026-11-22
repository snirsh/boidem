# examples/hi

`index.html` is a one-page explainer for boidem. It covers what boidem publishes, how a deploy reaches R2, how a visit gets served, and what boidem will never do. It is planned as the first real boidem upload, on the slug `hi`.

The page is one self-contained file. CSS, JavaScript, and SVG are inline. It uses system fonts and makes no network requests. It also uses no cookies or storage APIs, so it runs under the sandbox CSP that boidem stamps on every response.

## Preview it locally

Serve this folder with any static server:

	cd examples/hi
	python3 -m http.server 8000

Then open <http://localhost:8000/>. The page uses relative URLs only, so it also works from a server rooted at the repository (`/examples/hi/`).

## Publishing

Do not publish this page until Snir okays it. When the upload API lands, it goes up on the slug `hi`.
