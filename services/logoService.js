import { escaparMarkup } from "./escapeService.js";

export function gerarLogoSVG(
nomeEmpresa
) {

return `
<svg
width="220"
height="60"
xmlns="http://www.w3.org/2000/svg"

>

<rect
width="60"
height="60"
rx="14"
fill="#6366F1"
/>

<text
x="80"
y="40"
font-size="28"
fill="#111827"
font-family="Arial"
font-weight="bold"

>

${escaparMarkup(nomeEmpresa)} </text>

</svg>
`;

}
