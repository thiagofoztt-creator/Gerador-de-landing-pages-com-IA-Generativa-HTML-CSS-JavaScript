const categorias = {

tecnologia: [
"https://images.unsplash.com/photo-1518770660439-4636190af475",
"https://images.unsplash.com/photo-1498050108023-c5249f4df085"
],

petshop: [
"https://images.unsplash.com/photo-1517849845537-4d257902454a",
"https://images.unsplash.com/photo-1548199973-03cce0bbc87b"
],

ecommerce: [
"https://images.unsplash.com/photo-1523275335684-37898b6baf30",
"https://images.unsplash.com/photo-1505740420928-5e560c06d30e"
]

};

export function obterImagens(
categoria = "tecnologia"
) {

return (
categorias[categoria] ||
categorias.tecnologia
);

}
