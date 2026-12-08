import { type Resident } from "./data";
import styles from "./story.module.css";

export function Portrait({
  pet,
  photo,
}: {
  pet: Resident;
  photo?: string | null;
}) {
  if (photo)
    return (
      <img
        className={styles.photo}
        src={"/resident-avatar/" + photo}
        alt={pet.name + " 的头像"}
        width="512"
        height="512"
      />
    );
  if (pet.species === "turtle")
    return (
      <img className={styles.illustration} src="/pond.svg" alt="湿地小屋插画" />
    );
  const rabbit = pet.species === "rabbit",
    cat = pet.species === "cat",
    dog = pet.species === "dog";
  return (
    <svg
      role="img"
      aria-label="住户插画"
      viewBox="0 0 320 240"
      className={styles.illustration}
    >
      <rect width="320" height="240" fill={rabbit ? "#e8efcd" : "#fbdec2"} />
      <circle cx="251" cy="53" r="22" fill="#f6bc44" />
      <path
        d="M0 138Q76 89 157 132T320 111V240H0Z"
        fill={rabbit ? "#acc99a" : "#edb892"}
      />
      <path d="M0 166Q83 140 148 168T320 147V240H0Z" fill="#739e76" />
      {rabbit || cat || dog ? (
        <g stroke="#3a4337" strokeWidth="3" strokeLinejoin="round">
          {rabbit ? (
            <>
              <path
                fill="#fff7e8"
                d="M111 123C65 18 120-18 147 105M174 105C188-13 249 5 211 120"
              />
              <path
                strokeWidth="12"
                strokeLinecap="round"
                stroke="#efb8a5"
                d="M110 52L125 92M209 47L194 91"
              />
            </>
          ) : cat ? (
            <path fill="#f5ac64" d="M92 140L90 52 147 98H178L234 50 228 141Z" />
          ) : null}
          <path
            d="M85 175Q78 85 158 85Q238 85 235 175Q230 208 157 208Q91 208 85 175Z"
            fill={rabbit ? "#fff8e9" : cat ? "#f5ac64" : "#ebbb80"}
          />
          {dog && (
            <path
              d="M118 92Q91 63 63 127Q52 168 92 156L112 128M203 92Q228 65 257 127Q269 168 229 156L208 128"
              fill="#985838"
            />
          )}
          <g fill="#343e33" stroke="none">
            <ellipse cx="124" cy="146" rx="5" ry="7" />
            <ellipse cx="197" cy="146" rx="5" ry="7" />
            <path d="M152 155Q160 150 169 155L161 163Z" />
          </g>
          <path
            fill="none"
            strokeLinecap="round"
            d="M150 166Q155 172 161 163Q167 172 173 166"
          />
        </g>
      ) : (
        <path
          d="M156 213Q140 137 181 73M157 164Q93 174 87 111Q155 107 157 164M166 125Q240 139 241 80Q178 72 166 125"
          stroke="#38563b"
          strokeWidth="5"
          fill="#bccc79"
        />
      )}
      <path fill="#517553" d="M0 191Q55 173 102 201T202 199T320 180V240H0Z" />
      <path
        d="M37 198l-5-19m11 20 10-22m210 21-2-17m9 16 9-20"
        fill="none"
        stroke="#e4e9b3"
        strokeWidth="4"
        strokeLinecap="round"
      />
    </svg>
  );
}
