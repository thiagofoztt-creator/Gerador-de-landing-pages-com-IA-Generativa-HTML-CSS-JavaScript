import { escaparMarkup } from "./escapeService.js";

export function gerarSEO({

titulo,

descricao,

imagem,

url

}) {

return `

<title>${escaparMarkup(titulo)}</title>

<meta
name="description"
content="${escaparMarkup(descricao)}"

>

<meta
property="og:title"
content="${escaparMarkup(titulo)}"

>

<meta
property="og:description"
content="${escaparMarkup(descricao)}"

>

<meta
property="og:image"
content="${escaparMarkup(imagem)}"

>

<meta
property="og:url"
content="${escaparMarkup(url)}"

>

<meta
property="og:type"
content="website"

>

<meta
name="twitter:card"
content="summary_large_image"

>

`;

}
