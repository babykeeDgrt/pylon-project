<script lang="ts">
	let { size = 32, class: className = '' }: { size?: number; class?: string } = $props();

	const uid = $props.id();
	const leftGradId = `${uid}-em-l`;
	const rightGradId = `${uid}-em-r`;
</script>

<svg
	width={size}
	height={size}
	viewBox="0 0 100 100"
	fill="none"
	xmlns="http://www.w3.org/2000/svg"
	preserveAspectRatio="xMidYMid meet"
	class={className}
	aria-hidden="true"
>
	<defs>
		<linearGradient id={leftGradId} x1="18" y1="22" x2="54" y2="86" gradientUnits="userSpaceOnUse">
			<stop offset="0%" stop-color="#22f5a0" />
			<stop offset="100%" stop-color="#059669" />
		</linearGradient>
		<linearGradient id={rightGradId} x1="50" y1="12" x2="84" y2="86" gradientUnits="userSpaceOnUse">
			<stop offset="0%" stop-color="#14f195" />
			<stop offset="100%" stop-color="#04a76e" />
		</linearGradient>
	</defs>
	<!-- Faceted emerald outer lattice -->
	<g stroke-width="5.8" stroke-linejoin="miter" stroke-linecap="butt">
		<path d="M 46 26 L 28 36.5 L 43.5 36.5" stroke="url(#{leftGradId})" />
		<path d="M 54 26 L 72 36.5 L 56.5 36.5" stroke="url(#{rightGradId})" />
		<path d="M 42 41 L 19 52 L 36 62 M 19 52 L 39 52" stroke="url(#{leftGradId})" />
		<path d="M 58 41 L 81 52 L 64 62 M 81 52 L 61 52" stroke="url(#{rightGradId})" />
		<path d="M 44 33 L 58 44 M 56 33 L 42 44" stroke="#0b9a65" />
		<path d="M 41 44 L 62 61 M 59 44 L 38 61" stroke="#0fa870" />
		<path d="M 37 61 L 73 86 M 63 61 L 27 86" stroke="#10d486" />
		<path d="M 50 13 L 26 86 M 50 13 L 74 86" stroke="url(#{rightGradId})" />
	</g>
	<!-- Crisp inner highlight split (white left/center bevel vs neon emerald right) -->
	<g stroke-width="2.6" stroke-linejoin="miter" stroke-linecap="butt">
		<path d="M 46 26 L 29.5 36 L 43 36" stroke="#1df29c" />
		<path d="M 54 26 L 70.5 36 L 57 36" stroke="#14f195" />
		<path d="M 42 41 L 20.5 52 L 36 61.5 M 20.5 52 L 39 52" stroke="#1af29c" />
		<path d="M 58 41 L 79.5 52 L 64 61.5 M 79.5 52 L 61 52" stroke="#14f195" />
		<path d="M 50 13 L 40 44" stroke="#f8fafc" />
		<path d="M 50 13 L 59 42" stroke="#f8fafc" />
		<path d="M 50 37 L 42.5 43" stroke="#f8fafc" />
		<path d="M 50 51.5 L 38 62.5" stroke="#f8fafc" />
		<path d="M 39.5 46 L 27 86" stroke="#f8fafc" />
		<path d="M 50 71 L 27.5 86" stroke="#f8fafc" />
		<path d="M 37.5 62 L 50 71" stroke="#f8fafc" />
		<path d="M 59 42 L 65.5 64" stroke="#f8fafc" />
	</g>
	<!-- Downward outer barbs on upper cross-arms -->
	<polygon points="31.5,36 34.8,40.4 37.2,36" fill="#18f29c" />
	<polygon points="68.5,36 65.2,40.4 62.8,36" fill="#10d486" />
</svg>
