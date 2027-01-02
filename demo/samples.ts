/** The text for each language that has a grammar in the engine, and one without. */
export const samples = {
  typescript: `interface User {
  name: string;
  roles: string[];
}

// Alt-o selects more of the syntax, maf a function, and mia a parameter.
function greet(user: User, greeting = "Hello") {
  const roles = user.roles.join(", ");
  return \`\${greeting}, \${user.name} (\${roles})!\`;
}

console.log(greet({ name: "Helix", roles: ["editor", "engine"] }));
`,
  tsx: `type Props = { items: string[]; onSelect(item: string): void };

export function List({ items, onSelect }: Props) {
  return (
    <ul className="list">
      {items.map((item) => (
        <li key={item} onClick={() => onSelect(item)}>
          {item}
        </li>
      ))}
    </ul>
  );
}
`,
  javascript: `function fibonacci(n) {
  if (n < 2) {
    return n;
  }
  return fibonacci(n - 1) + fibonacci(n - 2);
}

const numbers = [1, 2, 3, 5, 8];
console.log(numbers.map((n) => fibonacci(n)));
`,
  json: `{
  "name": "helix",
  "keywords": ["editor", "modal"],
  "editor": { "scrolloff": 5, "auto-pairs": true }
}
`,
  text: `Helix selects first and then acts: w selects a word, and d deletes it.
Try xd to delete a line, or 2xJ to join two.

pear
apple
banana

Select the fruit with x and type :sort, or split lines with Alt-s.
Emoji such as 👩‍💻 and 示例 are one cursor each.
`,
};

export type Language = keyof typeof samples;
