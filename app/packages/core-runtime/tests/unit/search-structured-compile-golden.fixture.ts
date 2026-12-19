// Generated from the compiler of 08e3951ed5 (before F06) with the inputs of
// search-structured-compile-golden-cases.ts. Do not edit by hand.
export const goldenExpectation = String.raw`[
  {
    "name": "one word",
    "rendering": {
      "edges": "[{\"end\":1,\"leaves\":[0,1,1,1],\"start\":0}]",
      "leadingTitle": "null",
      "leaves": [
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stena\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stena\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stena\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stena\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:c\"}],\"kind\":\"or\"}"
      ],
      "prefilter": "'t:stena' | 'x:stena' | 'm:c' | 'u:stena' | 'y:stena' | 'n:c'",
      "queryKey": "stena",
      "renderedLeaves": [
        "'t:stena' | 'x:stena'",
        "'t:stena' | 'x:stena' | 'm:c'"
      ],
      "scoreSlots": [
        [
          0,
          1,
          1,
          1
        ]
      ],
      "scoreTriples": [
        [
          [
            "'t:stena':A | 'x:stena':A",
            "'u:stena':A | 'y:stena':A"
          ],
          [
            "'t:stena':AB | 'x:stena':AB",
            "'u:stena':AB | 'y:stena':AB"
          ],
          [
            "'t:stena':ABC | 'x:stena':ABC",
            "'u:stena':ABC | 'y:stena':ABC"
          ]
        ],
        [
          [
            "'t:stena':A | 'x:stena':A | 'm:c':A",
            "'u:stena':A | 'y:stena':A | 'n:c':A"
          ],
          [
            "'t:stena':AB | 'x:stena':AB | 'm:c':AB",
            "'u:stena':AB | 'y:stena':AB | 'n:c':AB"
          ],
          [
            "'t:stena':ABC | 'x:stena':ABC | 'm:c':ABC",
            "'u:stena':ABC | 'y:stena':ABC | 'n:c':ABC"
          ]
        ]
      ],
      "tierFormulas": [
        "{\"formula\":{\"index\":0,\"kind\":\"leaf\"},\"mechanism\":\"direct\"}",
        "{\"formula\":{\"index\":1,\"kind\":\"leaf\"},\"mechanism\":\"morphology\"}",
        "{\"formula\":{\"index\":1,\"kind\":\"leaf\"},\"mechanism\":\"synonym\"}",
        "{\"formula\":{\"index\":1,\"kind\":\"leaf\"},\"mechanism\":\"typo\"}"
      ]
    }
  },
  {
    "name": "one word, typo",
    "rendering": {
      "edges": "[{\"end\":1,\"leaves\":[0,0,0,1],\"start\":0}]",
      "leadingTitle": "null",
      "leaves": [
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televzor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:televzor\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televzor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:televzor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televizor\"}],\"kind\":\"or\"}"
      ],
      "prefilter": "'t:televzor' | 'x:televzor' | 't:televizor' | 'u:televzor' | 'y:televzor' | 'u:televizor'",
      "queryKey": "televzor",
      "renderedLeaves": [
        "'t:televzor' | 'x:televzor'",
        "'t:televzor' | 'x:televzor' | 't:televizor'"
      ],
      "scoreSlots": [
        [
          0,
          0,
          0,
          1
        ]
      ],
      "scoreTriples": [
        [
          [
            "'t:televzor':A | 'x:televzor':A",
            "'u:televzor':A | 'y:televzor':A"
          ],
          [
            "'t:televzor':AB | 'x:televzor':AB",
            "'u:televzor':AB | 'y:televzor':AB"
          ],
          [
            "'t:televzor':ABC | 'x:televzor':ABC",
            "'u:televzor':ABC | 'y:televzor':ABC"
          ]
        ],
        [
          [
            "'t:televzor':A | 'x:televzor':A | 't:televizor':A",
            "'u:televzor':A | 'y:televzor':A | 'u:televizor':A"
          ],
          [
            "'t:televzor':AB | 'x:televzor':AB | 't:televizor':AB",
            "'u:televzor':AB | 'y:televzor':AB | 'u:televizor':AB"
          ],
          [
            "'t:televzor':ABC | 'x:televzor':ABC | 't:televizor':ABC",
            "'u:televzor':ABC | 'y:televzor':ABC | 'u:televizor':ABC"
          ]
        ]
      ],
      "tierFormulas": [
        "{\"formula\":{\"index\":0,\"kind\":\"leaf\"},\"mechanism\":\"direct\"}",
        "{\"formula\":{\"index\":0,\"kind\":\"leaf\"},\"mechanism\":\"morphology\"}",
        "{\"formula\":{\"index\":0,\"kind\":\"leaf\"},\"mechanism\":\"synonym\"}",
        "{\"formula\":{\"index\":1,\"kind\":\"leaf\"},\"mechanism\":\"typo\"}"
      ]
    }
  },
  {
    "name": "three words",
    "rendering": {
      "edges": "[{\"end\":1,\"leaves\":[0,1,1,1],\"start\":0},{\"end\":2,\"leaves\":[2,3,3,3],\"start\":1},{\"end\":3,\"leaves\":[4,5,5,5],\"start\":2}]",
      "leadingTitle": "null",
      "leaves": [
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:dreveny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:dreveny\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:dreveny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:dreveny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:14\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stul\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stul\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stul\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stul\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:1e\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televizor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:televizor\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televizor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:televizor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:k\"}],\"kind\":\"or\"}"
      ],
      "prefilter": "( 't:dreveny' | 'x:dreveny' | 'm:14' | 'u:dreveny' | 'y:dreveny' | 'n:14' ) & ( 't:stul' | 'x:stul' | 'm:1e' | 'u:stul' | 'y:stul' | 'n:1e' ) & ( 't:televizor' | 'x:televizor' | 'm:k' | 'u:televizor' | 'y:televizor' | 'n:k' )",
      "queryKey": "dreveny stul televizor",
      "renderedLeaves": [
        "'t:dreveny' | 'x:dreveny'",
        "'t:dreveny' | 'x:dreveny' | 'm:14'",
        "'t:stul' | 'x:stul'",
        "'t:stul' | 'x:stul' | 'm:1e'",
        "'t:televizor' | 'x:televizor'",
        "'t:televizor' | 'x:televizor' | 'm:k'"
      ],
      "scoreSlots": [
        [
          0,
          1,
          1,
          1
        ],
        [
          2,
          3,
          3,
          3
        ],
        [
          4,
          5,
          5,
          5
        ]
      ],
      "scoreTriples": [
        [
          [
            "'t:dreveny':A | 'x:dreveny':A",
            "'u:dreveny':A | 'y:dreveny':A"
          ],
          [
            "'t:dreveny':AB | 'x:dreveny':AB",
            "'u:dreveny':AB | 'y:dreveny':AB"
          ],
          [
            "'t:dreveny':ABC | 'x:dreveny':ABC",
            "'u:dreveny':ABC | 'y:dreveny':ABC"
          ]
        ],
        [
          [
            "'t:dreveny':A | 'x:dreveny':A | 'm:14':A",
            "'u:dreveny':A | 'y:dreveny':A | 'n:14':A"
          ],
          [
            "'t:dreveny':AB | 'x:dreveny':AB | 'm:14':AB",
            "'u:dreveny':AB | 'y:dreveny':AB | 'n:14':AB"
          ],
          [
            "'t:dreveny':ABC | 'x:dreveny':ABC | 'm:14':ABC",
            "'u:dreveny':ABC | 'y:dreveny':ABC | 'n:14':ABC"
          ]
        ],
        [
          [
            "'t:stul':A | 'x:stul':A",
            "'u:stul':A | 'y:stul':A"
          ],
          [
            "'t:stul':AB | 'x:stul':AB",
            "'u:stul':AB | 'y:stul':AB"
          ],
          [
            "'t:stul':ABC | 'x:stul':ABC",
            "'u:stul':ABC | 'y:stul':ABC"
          ]
        ],
        [
          [
            "'t:stul':A | 'x:stul':A | 'm:1e':A",
            "'u:stul':A | 'y:stul':A | 'n:1e':A"
          ],
          [
            "'t:stul':AB | 'x:stul':AB | 'm:1e':AB",
            "'u:stul':AB | 'y:stul':AB | 'n:1e':AB"
          ],
          [
            "'t:stul':ABC | 'x:stul':ABC | 'm:1e':ABC",
            "'u:stul':ABC | 'y:stul':ABC | 'n:1e':ABC"
          ]
        ],
        [
          [
            "'t:televizor':A | 'x:televizor':A",
            "'u:televizor':A | 'y:televizor':A"
          ],
          [
            "'t:televizor':AB | 'x:televizor':AB",
            "'u:televizor':AB | 'y:televizor':AB"
          ],
          [
            "'t:televizor':ABC | 'x:televizor':ABC",
            "'u:televizor':ABC | 'y:televizor':ABC"
          ]
        ],
        [
          [
            "'t:televizor':A | 'x:televizor':A | 'm:k':A",
            "'u:televizor':A | 'y:televizor':A | 'n:k':A"
          ],
          [
            "'t:televizor':AB | 'x:televizor':AB | 'm:k':AB",
            "'u:televizor':AB | 'y:televizor':AB | 'n:k':AB"
          ],
          [
            "'t:televizor':ABC | 'x:televizor':ABC | 'm:k':ABC",
            "'u:televizor':ABC | 'y:televizor':ABC | 'n:k':ABC"
          ]
        ]
      ],
      "tierFormulas": [
        "{\"formula\":{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":2,\"kind\":\"leaf\"},{\"index\":4,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"direct\"}",
        "{\"formula\":{\"items\":[{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"},{\"index\":5,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"morphology\"}",
        "{\"formula\":{\"items\":[{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"},{\"index\":5,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"synonym\"}",
        "{\"formula\":{\"items\":[{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"},{\"index\":5,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"typo\"}"
      ]
    }
  },
  {
    "name": "three words, typo",
    "rendering": {
      "edges": "[{\"end\":1,\"leaves\":[0,0,0,1],\"start\":0},{\"end\":2,\"leaves\":[2,3,3,3],\"start\":1},{\"end\":3,\"leaves\":[4,4,4,5],\"start\":2}]",
      "leadingTitle": "null",
      "leaves": [
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:drevny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:drevny\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:drevny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:drevny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:dreveny\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stul\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stul\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stul\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stul\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:1e\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televzor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:televzor\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televzor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:televzor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televizor\"}],\"kind\":\"or\"}"
      ],
      "prefilter": "( 't:drevny' | 'x:drevny' | 't:dreveny' | 'u:drevny' | 'y:drevny' | 'u:dreveny' ) & ( 't:stul' | 'x:stul' | 'm:1e' | 'u:stul' | 'y:stul' | 'n:1e' ) & ( 't:televzor' | 'x:televzor' | 't:televizor' | 'u:televzor' | 'y:televzor' | 'u:televizor' )",
      "queryKey": "drevny stul televzor",
      "renderedLeaves": [
        "'t:drevny' | 'x:drevny'",
        "'t:drevny' | 'x:drevny' | 't:dreveny'",
        "'t:stul' | 'x:stul'",
        "'t:stul' | 'x:stul' | 'm:1e'",
        "'t:televzor' | 'x:televzor'",
        "'t:televzor' | 'x:televzor' | 't:televizor'"
      ],
      "scoreSlots": [
        [
          0,
          0,
          0,
          1
        ],
        [
          2,
          3,
          3,
          3
        ],
        [
          4,
          4,
          4,
          5
        ]
      ],
      "scoreTriples": [
        [
          [
            "'t:drevny':A | 'x:drevny':A",
            "'u:drevny':A | 'y:drevny':A"
          ],
          [
            "'t:drevny':AB | 'x:drevny':AB",
            "'u:drevny':AB | 'y:drevny':AB"
          ],
          [
            "'t:drevny':ABC | 'x:drevny':ABC",
            "'u:drevny':ABC | 'y:drevny':ABC"
          ]
        ],
        [
          [
            "'t:drevny':A | 'x:drevny':A | 't:dreveny':A",
            "'u:drevny':A | 'y:drevny':A | 'u:dreveny':A"
          ],
          [
            "'t:drevny':AB | 'x:drevny':AB | 't:dreveny':AB",
            "'u:drevny':AB | 'y:drevny':AB | 'u:dreveny':AB"
          ],
          [
            "'t:drevny':ABC | 'x:drevny':ABC | 't:dreveny':ABC",
            "'u:drevny':ABC | 'y:drevny':ABC | 'u:dreveny':ABC"
          ]
        ],
        [
          [
            "'t:stul':A | 'x:stul':A",
            "'u:stul':A | 'y:stul':A"
          ],
          [
            "'t:stul':AB | 'x:stul':AB",
            "'u:stul':AB | 'y:stul':AB"
          ],
          [
            "'t:stul':ABC | 'x:stul':ABC",
            "'u:stul':ABC | 'y:stul':ABC"
          ]
        ],
        [
          [
            "'t:stul':A | 'x:stul':A | 'm:1e':A",
            "'u:stul':A | 'y:stul':A | 'n:1e':A"
          ],
          [
            "'t:stul':AB | 'x:stul':AB | 'm:1e':AB",
            "'u:stul':AB | 'y:stul':AB | 'n:1e':AB"
          ],
          [
            "'t:stul':ABC | 'x:stul':ABC | 'm:1e':ABC",
            "'u:stul':ABC | 'y:stul':ABC | 'n:1e':ABC"
          ]
        ],
        [
          [
            "'t:televzor':A | 'x:televzor':A",
            "'u:televzor':A | 'y:televzor':A"
          ],
          [
            "'t:televzor':AB | 'x:televzor':AB",
            "'u:televzor':AB | 'y:televzor':AB"
          ],
          [
            "'t:televzor':ABC | 'x:televzor':ABC",
            "'u:televzor':ABC | 'y:televzor':ABC"
          ]
        ],
        [
          [
            "'t:televzor':A | 'x:televzor':A | 't:televizor':A",
            "'u:televzor':A | 'y:televzor':A | 'u:televizor':A"
          ],
          [
            "'t:televzor':AB | 'x:televzor':AB | 't:televizor':AB",
            "'u:televzor':AB | 'y:televzor':AB | 'u:televizor':AB"
          ],
          [
            "'t:televzor':ABC | 'x:televzor':ABC | 't:televizor':ABC",
            "'u:televzor':ABC | 'y:televzor':ABC | 'u:televizor':ABC"
          ]
        ]
      ],
      "tierFormulas": [
        "{\"formula\":{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":2,\"kind\":\"leaf\"},{\"index\":4,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"direct\"}",
        "{\"formula\":{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"},{\"index\":4,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"morphology\"}",
        "{\"formula\":{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"},{\"index\":4,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"synonym\"}",
        "{\"formula\":{\"items\":[{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"},{\"index\":5,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"typo\"}"
      ]
    }
  },
  {
    "name": "eight words",
    "rendering": {
      "edges": "[{\"end\":1,\"leaves\":[0,1,1,1],\"start\":0},{\"end\":2,\"leaves\":[2,3,3,3],\"start\":1},{\"end\":3,\"leaves\":[4,5,5,5],\"start\":2},{\"end\":4,\"leaves\":[6,7,7,7],\"start\":3},{\"end\":5,\"leaves\":[8,9,9,9],\"start\":4},{\"end\":6,\"leaves\":[10,10,10,10],\"start\":5},{\"end\":7,\"leaves\":[11,12,12,12],\"start\":6},{\"end\":8,\"leaves\":[13,14,14,14],\"start\":7}]",
      "leadingTitle": "null",
      "leaves": [
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:velky\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:velky\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:velky\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:velky\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:28\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:cerny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:cerny\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:cerny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:cerny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:1y\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:dreveny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:dreveny\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:dreveny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:dreveny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:14\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stul\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stul\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stul\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stul\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:1e\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:drzak\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:drzak\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:drzak\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:drzak\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:u\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:na\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:na\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stenu\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stenu\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stenu\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stenu\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:c\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televizor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:televizor\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televizor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:televizor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:k\"}],\"kind\":\"or\"}"
      ],
      "prefilter": "( 't:velky' | 'x:velky' | 'm:28' | 'u:velky' | 'y:velky' | 'n:28' ) & ( 't:cerny' | 'x:cerny' | 'm:1y' | 'u:cerny' | 'y:cerny' | 'n:1y' ) & ( 't:dreveny' | 'x:dreveny' | 'm:14' | 'u:dreveny' | 'y:dreveny' | 'n:14' ) & ( 't:stul' | 'x:stul' | 'm:1e' | 'u:stul' | 'y:stul' | 'n:1e' ) & ( 't:drzak' | 'x:drzak' | 'm:u' | 'u:drzak' | 'y:drzak' | 'n:u' ) & ( 't:na' | 'x:na' | 'u:na' | 'y:na' ) & ( 't:stenu' | 'x:stenu' | 'm:c' | 'u:stenu' | 'y:stenu' | 'n:c' ) & ( 't:televizor' | 'x:televizor' | 'm:k' | 'u:televizor' | 'y:televizor' | 'n:k' )",
      "queryKey": "velky cerny dreveny stul drzak na stenu televizor",
      "renderedLeaves": [
        "'t:velky' | 'x:velky'",
        "'t:velky' | 'x:velky' | 'm:28'",
        "'t:cerny' | 'x:cerny'",
        "'t:cerny' | 'x:cerny' | 'm:1y'",
        "'t:dreveny' | 'x:dreveny'",
        "'t:dreveny' | 'x:dreveny' | 'm:14'",
        "'t:stul' | 'x:stul'",
        "'t:stul' | 'x:stul' | 'm:1e'",
        "'t:drzak' | 'x:drzak'",
        "'t:drzak' | 'x:drzak' | 'm:u'",
        "'t:na' | 'x:na'",
        "'t:stenu' | 'x:stenu'",
        "'t:stenu' | 'x:stenu' | 'm:c'",
        "'t:televizor' | 'x:televizor'",
        "'t:televizor' | 'x:televizor' | 'm:k'"
      ],
      "scoreSlots": [
        [
          0,
          1,
          1,
          1
        ],
        [
          2,
          3,
          3,
          3
        ],
        [
          4,
          5,
          5,
          5
        ],
        [
          6,
          7,
          7,
          7
        ],
        [
          8,
          9,
          9,
          9
        ],
        [
          10,
          10,
          10,
          10
        ],
        [
          11,
          12,
          12,
          12
        ],
        [
          13,
          14,
          14,
          14
        ]
      ],
      "scoreTriples": [
        [
          [
            "'t:velky':A | 'x:velky':A",
            "'u:velky':A | 'y:velky':A"
          ],
          [
            "'t:velky':AB | 'x:velky':AB",
            "'u:velky':AB | 'y:velky':AB"
          ],
          [
            "'t:velky':ABC | 'x:velky':ABC",
            "'u:velky':ABC | 'y:velky':ABC"
          ]
        ],
        [
          [
            "'t:velky':A | 'x:velky':A | 'm:28':A",
            "'u:velky':A | 'y:velky':A | 'n:28':A"
          ],
          [
            "'t:velky':AB | 'x:velky':AB | 'm:28':AB",
            "'u:velky':AB | 'y:velky':AB | 'n:28':AB"
          ],
          [
            "'t:velky':ABC | 'x:velky':ABC | 'm:28':ABC",
            "'u:velky':ABC | 'y:velky':ABC | 'n:28':ABC"
          ]
        ],
        [
          [
            "'t:cerny':A | 'x:cerny':A",
            "'u:cerny':A | 'y:cerny':A"
          ],
          [
            "'t:cerny':AB | 'x:cerny':AB",
            "'u:cerny':AB | 'y:cerny':AB"
          ],
          [
            "'t:cerny':ABC | 'x:cerny':ABC",
            "'u:cerny':ABC | 'y:cerny':ABC"
          ]
        ],
        [
          [
            "'t:cerny':A | 'x:cerny':A | 'm:1y':A",
            "'u:cerny':A | 'y:cerny':A | 'n:1y':A"
          ],
          [
            "'t:cerny':AB | 'x:cerny':AB | 'm:1y':AB",
            "'u:cerny':AB | 'y:cerny':AB | 'n:1y':AB"
          ],
          [
            "'t:cerny':ABC | 'x:cerny':ABC | 'm:1y':ABC",
            "'u:cerny':ABC | 'y:cerny':ABC | 'n:1y':ABC"
          ]
        ],
        [
          [
            "'t:dreveny':A | 'x:dreveny':A",
            "'u:dreveny':A | 'y:dreveny':A"
          ],
          [
            "'t:dreveny':AB | 'x:dreveny':AB",
            "'u:dreveny':AB | 'y:dreveny':AB"
          ],
          [
            "'t:dreveny':ABC | 'x:dreveny':ABC",
            "'u:dreveny':ABC | 'y:dreveny':ABC"
          ]
        ],
        [
          [
            "'t:dreveny':A | 'x:dreveny':A | 'm:14':A",
            "'u:dreveny':A | 'y:dreveny':A | 'n:14':A"
          ],
          [
            "'t:dreveny':AB | 'x:dreveny':AB | 'm:14':AB",
            "'u:dreveny':AB | 'y:dreveny':AB | 'n:14':AB"
          ],
          [
            "'t:dreveny':ABC | 'x:dreveny':ABC | 'm:14':ABC",
            "'u:dreveny':ABC | 'y:dreveny':ABC | 'n:14':ABC"
          ]
        ],
        [
          [
            "'t:stul':A | 'x:stul':A",
            "'u:stul':A | 'y:stul':A"
          ],
          [
            "'t:stul':AB | 'x:stul':AB",
            "'u:stul':AB | 'y:stul':AB"
          ],
          [
            "'t:stul':ABC | 'x:stul':ABC",
            "'u:stul':ABC | 'y:stul':ABC"
          ]
        ],
        [
          [
            "'t:stul':A | 'x:stul':A | 'm:1e':A",
            "'u:stul':A | 'y:stul':A | 'n:1e':A"
          ],
          [
            "'t:stul':AB | 'x:stul':AB | 'm:1e':AB",
            "'u:stul':AB | 'y:stul':AB | 'n:1e':AB"
          ],
          [
            "'t:stul':ABC | 'x:stul':ABC | 'm:1e':ABC",
            "'u:stul':ABC | 'y:stul':ABC | 'n:1e':ABC"
          ]
        ],
        [
          [
            "'t:drzak':A | 'x:drzak':A",
            "'u:drzak':A | 'y:drzak':A"
          ],
          [
            "'t:drzak':AB | 'x:drzak':AB",
            "'u:drzak':AB | 'y:drzak':AB"
          ],
          [
            "'t:drzak':ABC | 'x:drzak':ABC",
            "'u:drzak':ABC | 'y:drzak':ABC"
          ]
        ],
        [
          [
            "'t:drzak':A | 'x:drzak':A | 'm:u':A",
            "'u:drzak':A | 'y:drzak':A | 'n:u':A"
          ],
          [
            "'t:drzak':AB | 'x:drzak':AB | 'm:u':AB",
            "'u:drzak':AB | 'y:drzak':AB | 'n:u':AB"
          ],
          [
            "'t:drzak':ABC | 'x:drzak':ABC | 'm:u':ABC",
            "'u:drzak':ABC | 'y:drzak':ABC | 'n:u':ABC"
          ]
        ],
        [
          [
            "'t:na':A | 'x:na':A",
            "'u:na':A | 'y:na':A"
          ],
          [
            "'t:na':AB | 'x:na':AB",
            "'u:na':AB | 'y:na':AB"
          ],
          [
            "'t:na':ABC | 'x:na':ABC",
            "'u:na':ABC | 'y:na':ABC"
          ]
        ],
        [
          [
            "'t:stenu':A | 'x:stenu':A",
            "'u:stenu':A | 'y:stenu':A"
          ],
          [
            "'t:stenu':AB | 'x:stenu':AB",
            "'u:stenu':AB | 'y:stenu':AB"
          ],
          [
            "'t:stenu':ABC | 'x:stenu':ABC",
            "'u:stenu':ABC | 'y:stenu':ABC"
          ]
        ],
        [
          [
            "'t:stenu':A | 'x:stenu':A | 'm:c':A",
            "'u:stenu':A | 'y:stenu':A | 'n:c':A"
          ],
          [
            "'t:stenu':AB | 'x:stenu':AB | 'm:c':AB",
            "'u:stenu':AB | 'y:stenu':AB | 'n:c':AB"
          ],
          [
            "'t:stenu':ABC | 'x:stenu':ABC | 'm:c':ABC",
            "'u:stenu':ABC | 'y:stenu':ABC | 'n:c':ABC"
          ]
        ],
        [
          [
            "'t:televizor':A | 'x:televizor':A",
            "'u:televizor':A | 'y:televizor':A"
          ],
          [
            "'t:televizor':AB | 'x:televizor':AB",
            "'u:televizor':AB | 'y:televizor':AB"
          ],
          [
            "'t:televizor':ABC | 'x:televizor':ABC",
            "'u:televizor':ABC | 'y:televizor':ABC"
          ]
        ],
        [
          [
            "'t:televizor':A | 'x:televizor':A | 'm:k':A",
            "'u:televizor':A | 'y:televizor':A | 'n:k':A"
          ],
          [
            "'t:televizor':AB | 'x:televizor':AB | 'm:k':AB",
            "'u:televizor':AB | 'y:televizor':AB | 'n:k':AB"
          ],
          [
            "'t:televizor':ABC | 'x:televizor':ABC | 'm:k':ABC",
            "'u:televizor':ABC | 'y:televizor':ABC | 'n:k':ABC"
          ]
        ]
      ],
      "tierFormulas": [
        "{\"formula\":{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":2,\"kind\":\"leaf\"},{\"index\":4,\"kind\":\"leaf\"},{\"index\":6,\"kind\":\"leaf\"},{\"index\":8,\"kind\":\"leaf\"},{\"index\":10,\"kind\":\"leaf\"},{\"index\":11,\"kind\":\"leaf\"},{\"index\":13,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"direct\"}",
        "{\"formula\":{\"items\":[{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"},{\"index\":5,\"kind\":\"leaf\"},{\"index\":7,\"kind\":\"leaf\"},{\"index\":9,\"kind\":\"leaf\"},{\"index\":10,\"kind\":\"leaf\"},{\"index\":12,\"kind\":\"leaf\"},{\"index\":14,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"morphology\"}",
        "{\"formula\":{\"items\":[{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"},{\"index\":5,\"kind\":\"leaf\"},{\"index\":7,\"kind\":\"leaf\"},{\"index\":9,\"kind\":\"leaf\"},{\"index\":10,\"kind\":\"leaf\"},{\"index\":12,\"kind\":\"leaf\"},{\"index\":14,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"synonym\"}",
        "{\"formula\":{\"items\":[{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"},{\"index\":5,\"kind\":\"leaf\"},{\"index\":7,\"kind\":\"leaf\"},{\"index\":9,\"kind\":\"leaf\"},{\"index\":10,\"kind\":\"leaf\"},{\"index\":12,\"kind\":\"leaf\"},{\"index\":14,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"typo\"}"
      ]
    }
  },
  {
    "name": "eight words, typo",
    "rendering": {
      "edges": "[{\"end\":1,\"leaves\":[0,1,1,1],\"start\":0},{\"end\":2,\"leaves\":[2,3,3,3],\"start\":1},{\"end\":3,\"leaves\":[4,4,4,5],\"start\":2},{\"end\":4,\"leaves\":[6,7,7,7],\"start\":3},{\"end\":5,\"leaves\":[8,9,9,9],\"start\":4},{\"end\":6,\"leaves\":[10,10,10,10],\"start\":5},{\"end\":7,\"leaves\":[11,12,12,12],\"start\":6},{\"end\":8,\"leaves\":[13,13,13,14],\"start\":7}]",
      "leadingTitle": "null",
      "leaves": [
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:velky\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:velky\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:velky\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:velky\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:28\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:cerny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:cerny\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:cerny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:cerny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:1y\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:drevny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:drevny\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:drevny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:drevny\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:dreveny\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stul\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stul\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stul\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stul\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:1e\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:drzak\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:drzak\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:drzak\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:drzak\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:u\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:na\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:na\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stenu\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stenu\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stenu\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stenu\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:c\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televzor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:televzor\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televzor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:televzor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televizor\"}],\"kind\":\"or\"}"
      ],
      "prefilter": "( 't:velky' | 'x:velky' | 'm:28' | 'u:velky' | 'y:velky' | 'n:28' ) & ( 't:cerny' | 'x:cerny' | 'm:1y' | 'u:cerny' | 'y:cerny' | 'n:1y' ) & ( 't:drevny' | 'x:drevny' | 't:dreveny' | 'u:drevny' | 'y:drevny' | 'u:dreveny' ) & ( 't:stul' | 'x:stul' | 'm:1e' | 'u:stul' | 'y:stul' | 'n:1e' ) & ( 't:drzak' | 'x:drzak' | 'm:u' | 'u:drzak' | 'y:drzak' | 'n:u' ) & ( 't:na' | 'x:na' | 'u:na' | 'y:na' ) & ( 't:stenu' | 'x:stenu' | 'm:c' | 'u:stenu' | 'y:stenu' | 'n:c' ) & ( 't:televzor' | 'x:televzor' | 't:televizor' | 'u:televzor' | 'y:televzor' | 'u:televizor' )",
      "queryKey": "velky cerny drevny stul drzak na stenu televzor",
      "renderedLeaves": [
        "'t:velky' | 'x:velky'",
        "'t:velky' | 'x:velky' | 'm:28'",
        "'t:cerny' | 'x:cerny'",
        "'t:cerny' | 'x:cerny' | 'm:1y'",
        "'t:drevny' | 'x:drevny'",
        "'t:drevny' | 'x:drevny' | 't:dreveny'",
        "'t:stul' | 'x:stul'",
        "'t:stul' | 'x:stul' | 'm:1e'",
        "'t:drzak' | 'x:drzak'",
        "'t:drzak' | 'x:drzak' | 'm:u'",
        "'t:na' | 'x:na'",
        "'t:stenu' | 'x:stenu'",
        "'t:stenu' | 'x:stenu' | 'm:c'",
        "'t:televzor' | 'x:televzor'",
        "'t:televzor' | 'x:televzor' | 't:televizor'"
      ],
      "scoreSlots": [
        [
          0,
          1,
          1,
          1
        ],
        [
          2,
          3,
          3,
          3
        ],
        [
          4,
          4,
          4,
          5
        ],
        [
          6,
          7,
          7,
          7
        ],
        [
          8,
          9,
          9,
          9
        ],
        [
          10,
          10,
          10,
          10
        ],
        [
          11,
          12,
          12,
          12
        ],
        [
          13,
          13,
          13,
          14
        ]
      ],
      "scoreTriples": [
        [
          [
            "'t:velky':A | 'x:velky':A",
            "'u:velky':A | 'y:velky':A"
          ],
          [
            "'t:velky':AB | 'x:velky':AB",
            "'u:velky':AB | 'y:velky':AB"
          ],
          [
            "'t:velky':ABC | 'x:velky':ABC",
            "'u:velky':ABC | 'y:velky':ABC"
          ]
        ],
        [
          [
            "'t:velky':A | 'x:velky':A | 'm:28':A",
            "'u:velky':A | 'y:velky':A | 'n:28':A"
          ],
          [
            "'t:velky':AB | 'x:velky':AB | 'm:28':AB",
            "'u:velky':AB | 'y:velky':AB | 'n:28':AB"
          ],
          [
            "'t:velky':ABC | 'x:velky':ABC | 'm:28':ABC",
            "'u:velky':ABC | 'y:velky':ABC | 'n:28':ABC"
          ]
        ],
        [
          [
            "'t:cerny':A | 'x:cerny':A",
            "'u:cerny':A | 'y:cerny':A"
          ],
          [
            "'t:cerny':AB | 'x:cerny':AB",
            "'u:cerny':AB | 'y:cerny':AB"
          ],
          [
            "'t:cerny':ABC | 'x:cerny':ABC",
            "'u:cerny':ABC | 'y:cerny':ABC"
          ]
        ],
        [
          [
            "'t:cerny':A | 'x:cerny':A | 'm:1y':A",
            "'u:cerny':A | 'y:cerny':A | 'n:1y':A"
          ],
          [
            "'t:cerny':AB | 'x:cerny':AB | 'm:1y':AB",
            "'u:cerny':AB | 'y:cerny':AB | 'n:1y':AB"
          ],
          [
            "'t:cerny':ABC | 'x:cerny':ABC | 'm:1y':ABC",
            "'u:cerny':ABC | 'y:cerny':ABC | 'n:1y':ABC"
          ]
        ],
        [
          [
            "'t:drevny':A | 'x:drevny':A",
            "'u:drevny':A | 'y:drevny':A"
          ],
          [
            "'t:drevny':AB | 'x:drevny':AB",
            "'u:drevny':AB | 'y:drevny':AB"
          ],
          [
            "'t:drevny':ABC | 'x:drevny':ABC",
            "'u:drevny':ABC | 'y:drevny':ABC"
          ]
        ],
        [
          [
            "'t:drevny':A | 'x:drevny':A | 't:dreveny':A",
            "'u:drevny':A | 'y:drevny':A | 'u:dreveny':A"
          ],
          [
            "'t:drevny':AB | 'x:drevny':AB | 't:dreveny':AB",
            "'u:drevny':AB | 'y:drevny':AB | 'u:dreveny':AB"
          ],
          [
            "'t:drevny':ABC | 'x:drevny':ABC | 't:dreveny':ABC",
            "'u:drevny':ABC | 'y:drevny':ABC | 'u:dreveny':ABC"
          ]
        ],
        [
          [
            "'t:stul':A | 'x:stul':A",
            "'u:stul':A | 'y:stul':A"
          ],
          [
            "'t:stul':AB | 'x:stul':AB",
            "'u:stul':AB | 'y:stul':AB"
          ],
          [
            "'t:stul':ABC | 'x:stul':ABC",
            "'u:stul':ABC | 'y:stul':ABC"
          ]
        ],
        [
          [
            "'t:stul':A | 'x:stul':A | 'm:1e':A",
            "'u:stul':A | 'y:stul':A | 'n:1e':A"
          ],
          [
            "'t:stul':AB | 'x:stul':AB | 'm:1e':AB",
            "'u:stul':AB | 'y:stul':AB | 'n:1e':AB"
          ],
          [
            "'t:stul':ABC | 'x:stul':ABC | 'm:1e':ABC",
            "'u:stul':ABC | 'y:stul':ABC | 'n:1e':ABC"
          ]
        ],
        [
          [
            "'t:drzak':A | 'x:drzak':A",
            "'u:drzak':A | 'y:drzak':A"
          ],
          [
            "'t:drzak':AB | 'x:drzak':AB",
            "'u:drzak':AB | 'y:drzak':AB"
          ],
          [
            "'t:drzak':ABC | 'x:drzak':ABC",
            "'u:drzak':ABC | 'y:drzak':ABC"
          ]
        ],
        [
          [
            "'t:drzak':A | 'x:drzak':A | 'm:u':A",
            "'u:drzak':A | 'y:drzak':A | 'n:u':A"
          ],
          [
            "'t:drzak':AB | 'x:drzak':AB | 'm:u':AB",
            "'u:drzak':AB | 'y:drzak':AB | 'n:u':AB"
          ],
          [
            "'t:drzak':ABC | 'x:drzak':ABC | 'm:u':ABC",
            "'u:drzak':ABC | 'y:drzak':ABC | 'n:u':ABC"
          ]
        ],
        [
          [
            "'t:na':A | 'x:na':A",
            "'u:na':A | 'y:na':A"
          ],
          [
            "'t:na':AB | 'x:na':AB",
            "'u:na':AB | 'y:na':AB"
          ],
          [
            "'t:na':ABC | 'x:na':ABC",
            "'u:na':ABC | 'y:na':ABC"
          ]
        ],
        [
          [
            "'t:stenu':A | 'x:stenu':A",
            "'u:stenu':A | 'y:stenu':A"
          ],
          [
            "'t:stenu':AB | 'x:stenu':AB",
            "'u:stenu':AB | 'y:stenu':AB"
          ],
          [
            "'t:stenu':ABC | 'x:stenu':ABC",
            "'u:stenu':ABC | 'y:stenu':ABC"
          ]
        ],
        [
          [
            "'t:stenu':A | 'x:stenu':A | 'm:c':A",
            "'u:stenu':A | 'y:stenu':A | 'n:c':A"
          ],
          [
            "'t:stenu':AB | 'x:stenu':AB | 'm:c':AB",
            "'u:stenu':AB | 'y:stenu':AB | 'n:c':AB"
          ],
          [
            "'t:stenu':ABC | 'x:stenu':ABC | 'm:c':ABC",
            "'u:stenu':ABC | 'y:stenu':ABC | 'n:c':ABC"
          ]
        ],
        [
          [
            "'t:televzor':A | 'x:televzor':A",
            "'u:televzor':A | 'y:televzor':A"
          ],
          [
            "'t:televzor':AB | 'x:televzor':AB",
            "'u:televzor':AB | 'y:televzor':AB"
          ],
          [
            "'t:televzor':ABC | 'x:televzor':ABC",
            "'u:televzor':ABC | 'y:televzor':ABC"
          ]
        ],
        [
          [
            "'t:televzor':A | 'x:televzor':A | 't:televizor':A",
            "'u:televzor':A | 'y:televzor':A | 'u:televizor':A"
          ],
          [
            "'t:televzor':AB | 'x:televzor':AB | 't:televizor':AB",
            "'u:televzor':AB | 'y:televzor':AB | 'u:televizor':AB"
          ],
          [
            "'t:televzor':ABC | 'x:televzor':ABC | 't:televizor':ABC",
            "'u:televzor':ABC | 'y:televzor':ABC | 'u:televizor':ABC"
          ]
        ]
      ],
      "tierFormulas": [
        "{\"formula\":{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":2,\"kind\":\"leaf\"},{\"index\":4,\"kind\":\"leaf\"},{\"index\":6,\"kind\":\"leaf\"},{\"index\":8,\"kind\":\"leaf\"},{\"index\":10,\"kind\":\"leaf\"},{\"index\":11,\"kind\":\"leaf\"},{\"index\":13,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"direct\"}",
        "{\"formula\":{\"items\":[{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"},{\"index\":4,\"kind\":\"leaf\"},{\"index\":7,\"kind\":\"leaf\"},{\"index\":9,\"kind\":\"leaf\"},{\"index\":10,\"kind\":\"leaf\"},{\"index\":12,\"kind\":\"leaf\"},{\"index\":13,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"morphology\"}",
        "{\"formula\":{\"items\":[{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"},{\"index\":4,\"kind\":\"leaf\"},{\"index\":7,\"kind\":\"leaf\"},{\"index\":9,\"kind\":\"leaf\"},{\"index\":10,\"kind\":\"leaf\"},{\"index\":12,\"kind\":\"leaf\"},{\"index\":13,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"synonym\"}",
        "{\"formula\":{\"items\":[{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"},{\"index\":5,\"kind\":\"leaf\"},{\"index\":7,\"kind\":\"leaf\"},{\"index\":9,\"kind\":\"leaf\"},{\"index\":10,\"kind\":\"leaf\"},{\"index\":12,\"kind\":\"leaf\"},{\"index\":14,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"typo\"}"
      ]
    }
  },
  {
    "name": "synonyms",
    "rendering": {
      "edges": "[{\"end\":1,\"leaves\":[0,0,0,0],\"start\":0},{\"end\":2,\"leaves\":[1,1,1,1],\"start\":1},{\"end\":3,\"leaves\":[2,3,3,3],\"start\":2},{\"end\":2,\"leaves\":[null,null,4,4],\"start\":0,\"synonym\":{\"ruleRef\":\"rule-tv\",\"ruleRevision\":\"3\"}},{\"end\":3,\"leaves\":[null,null,5,5],\"start\":2,\"synonym\":{\"ruleRef\":\"rule-mount\",\"ruleRevision\":\"1\"}}]",
      "leadingTitle": "null",
      "leaves": [
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:led\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:led\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:tv\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:tv\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:drzak\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:drzak\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:drzak\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:drzak\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:u\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:televizor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:televizor\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:k\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:konzole\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:konzole\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:2i\"}],\"kind\":\"or\"}"
      ],
      "prefilter": "( 't:led' | 'x:led' | 'u:led' | 'y:led' ) & ( 't:tv' | 'x:tv' | 'u:tv' | 'y:tv' ) & ( 't:drzak' | 'x:drzak' | 'm:u' | 'u:drzak' | 'y:drzak' | 'n:u' | 't:konzole' | 'x:konzole' | 'm:2i' | 'u:konzole' | 'y:konzole' | 'n:2i' ) | ( 't:televizor' | 'x:televizor' | 'm:k' | 'u:televizor' | 'y:televizor' | 'n:k' ) & ( 't:drzak' | 'x:drzak' | 'm:u' | 'u:drzak' | 'y:drzak' | 'n:u' | 't:konzole' | 'x:konzole' | 'm:2i' | 'u:konzole' | 'y:konzole' | 'n:2i' )",
      "queryKey": "led tv drzak",
      "renderedLeaves": [
        "'t:led' | 'x:led'",
        "'t:tv' | 'x:tv'",
        "'t:drzak' | 'x:drzak'",
        "'t:drzak' | 'x:drzak' | 'm:u'",
        "'t:televizor' | 'x:televizor' | 'm:k'",
        "'t:konzole' | 'x:konzole' | 'm:2i'"
      ],
      "scoreSlots": [
        [
          0,
          0,
          1,
          1
        ],
        [
          2,
          2,
          3,
          3
        ],
        [
          4,
          5,
          6,
          6
        ]
      ],
      "scoreTriples": [
        [
          [
            "'t:led':A | 'x:led':A",
            "'u:led':A | 'y:led':A"
          ],
          [
            "'t:led':AB | 'x:led':AB",
            "'u:led':AB | 'y:led':AB"
          ],
          [
            "'t:led':ABC | 'x:led':ABC",
            "'u:led':ABC | 'y:led':ABC"
          ]
        ],
        [
          [
            "'t:led':A | 'x:led':A",
            "'u:led':A | 'y:led':A",
            "'t:televizor':A | 'x:televizor':A | 'm:k':A",
            "'u:televizor':A | 'y:televizor':A | 'n:k':A"
          ],
          [
            "'t:led':AB | 'x:led':AB",
            "'u:led':AB | 'y:led':AB",
            "'t:televizor':AB | 'x:televizor':AB | 'm:k':AB",
            "'u:televizor':AB | 'y:televizor':AB | 'n:k':AB"
          ],
          [
            "'t:led':ABC | 'x:led':ABC",
            "'u:led':ABC | 'y:led':ABC",
            "'t:televizor':ABC | 'x:televizor':ABC | 'm:k':ABC",
            "'u:televizor':ABC | 'y:televizor':ABC | 'n:k':ABC"
          ]
        ],
        [
          [
            "'t:tv':A | 'x:tv':A",
            "'u:tv':A | 'y:tv':A"
          ],
          [
            "'t:tv':AB | 'x:tv':AB",
            "'u:tv':AB | 'y:tv':AB"
          ],
          [
            "'t:tv':ABC | 'x:tv':ABC",
            "'u:tv':ABC | 'y:tv':ABC"
          ]
        ],
        [
          [
            "'t:tv':A | 'x:tv':A",
            "'u:tv':A | 'y:tv':A",
            "'t:televizor':A | 'x:televizor':A | 'm:k':A",
            "'u:televizor':A | 'y:televizor':A | 'n:k':A"
          ],
          [
            "'t:tv':AB | 'x:tv':AB",
            "'u:tv':AB | 'y:tv':AB",
            "'t:televizor':AB | 'x:televizor':AB | 'm:k':AB",
            "'u:televizor':AB | 'y:televizor':AB | 'n:k':AB"
          ],
          [
            "'t:tv':ABC | 'x:tv':ABC",
            "'u:tv':ABC | 'y:tv':ABC",
            "'t:televizor':ABC | 'x:televizor':ABC | 'm:k':ABC",
            "'u:televizor':ABC | 'y:televizor':ABC | 'n:k':ABC"
          ]
        ],
        [
          [
            "'t:drzak':A | 'x:drzak':A",
            "'u:drzak':A | 'y:drzak':A"
          ],
          [
            "'t:drzak':AB | 'x:drzak':AB",
            "'u:drzak':AB | 'y:drzak':AB"
          ],
          [
            "'t:drzak':ABC | 'x:drzak':ABC",
            "'u:drzak':ABC | 'y:drzak':ABC"
          ]
        ],
        [
          [
            "'t:drzak':A | 'x:drzak':A | 'm:u':A",
            "'u:drzak':A | 'y:drzak':A | 'n:u':A"
          ],
          [
            "'t:drzak':AB | 'x:drzak':AB | 'm:u':AB",
            "'u:drzak':AB | 'y:drzak':AB | 'n:u':AB"
          ],
          [
            "'t:drzak':ABC | 'x:drzak':ABC | 'm:u':ABC",
            "'u:drzak':ABC | 'y:drzak':ABC | 'n:u':ABC"
          ]
        ],
        [
          [
            "'t:drzak':A | 'x:drzak':A | 'm:u':A",
            "'u:drzak':A | 'y:drzak':A | 'n:u':A",
            "'t:konzole':A | 'x:konzole':A | 'm:2i':A",
            "'u:konzole':A | 'y:konzole':A | 'n:2i':A"
          ],
          [
            "'t:drzak':AB | 'x:drzak':AB | 'm:u':AB",
            "'u:drzak':AB | 'y:drzak':AB | 'n:u':AB",
            "'t:konzole':AB | 'x:konzole':AB | 'm:2i':AB",
            "'u:konzole':AB | 'y:konzole':AB | 'n:2i':AB"
          ],
          [
            "'t:drzak':ABC | 'x:drzak':ABC | 'm:u':ABC",
            "'u:drzak':ABC | 'y:drzak':ABC | 'n:u':ABC",
            "'t:konzole':ABC | 'x:konzole':ABC | 'm:2i':ABC",
            "'u:konzole':ABC | 'y:konzole':ABC | 'n:2i':ABC"
          ]
        ]
      ],
      "tierFormulas": [
        "{\"formula\":{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":1,\"kind\":\"leaf\"},{\"index\":2,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"direct\"}",
        "{\"formula\":{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"morphology\"}",
        "{\"formula\":{\"items\":[{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":1,\"kind\":\"leaf\"},{\"items\":[{\"index\":3,\"kind\":\"leaf\"},{\"index\":5,\"kind\":\"leaf\"}],\"kind\":\"or\"}],\"kind\":\"and\"},{\"items\":[{\"index\":4,\"kind\":\"leaf\"},{\"items\":[{\"index\":3,\"kind\":\"leaf\"},{\"index\":5,\"kind\":\"leaf\"}],\"kind\":\"or\"}],\"kind\":\"and\"}],\"kind\":\"or\"},\"mechanism\":\"synonym\"}",
        "{\"formula\":{\"items\":[{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":1,\"kind\":\"leaf\"},{\"items\":[{\"index\":3,\"kind\":\"leaf\"},{\"index\":5,\"kind\":\"leaf\"}],\"kind\":\"or\"}],\"kind\":\"and\"},{\"items\":[{\"index\":4,\"kind\":\"leaf\"},{\"items\":[{\"index\":3,\"kind\":\"leaf\"},{\"index\":5,\"kind\":\"leaf\"}],\"kind\":\"or\"}],\"kind\":\"and\"}],\"kind\":\"or\"},\"mechanism\":\"typo\"}"
      ]
    }
  },
  {
    "name": "prefix",
    "rendering": {
      "edges": "[{\"end\":1,\"leaves\":[0,0,0,0],\"start\":0},{\"end\":2,\"leaves\":[1,1,1,1],\"start\":1},{\"end\":3,\"leaves\":[2,2,2,2],\"start\":2}]",
      "leadingTitle": "null",
      "leaves": [
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:drz\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:drz\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"t:drz\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"x:drz\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:telev\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:telev\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"t:telev\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"x:telev\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:ste\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:ste\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"t:ste\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"x:ste\"}],\"kind\":\"or\"}"
      ],
      "prefilter": "( 't:drz' | 'x:drz' | 't:drz':* | 'x:drz':* | 'u:drz' | 'y:drz' | 'u:drz':* | 'y:drz':* ) & ( 't:telev' | 'x:telev' | 't:telev':* | 'x:telev':* | 'u:telev' | 'y:telev' | 'u:telev':* | 'y:telev':* ) & ( 't:ste' | 'x:ste' | 't:ste':* | 'x:ste':* | 'u:ste' | 'y:ste' | 'u:ste':* | 'y:ste':* )",
      "queryKey": "drz telev ste",
      "renderedLeaves": [
        "'t:drz' | 'x:drz' | 't:drz':* | 'x:drz':*",
        "'t:telev' | 'x:telev' | 't:telev':* | 'x:telev':*",
        "'t:ste' | 'x:ste' | 't:ste':* | 'x:ste':*"
      ],
      "scoreSlots": [
        [
          0,
          0,
          0,
          0
        ],
        [
          1,
          1,
          1,
          1
        ],
        [
          2,
          2,
          2,
          2
        ]
      ],
      "scoreTriples": [
        [
          [
            "'t:drz':A | 'x:drz':A | 't:drz':*A | 'x:drz':*A",
            "'u:drz':A | 'y:drz':A | 'u:drz':*A | 'y:drz':*A"
          ],
          [
            "'t:drz':AB | 'x:drz':AB | 't:drz':*AB | 'x:drz':*AB",
            "'u:drz':AB | 'y:drz':AB | 'u:drz':*AB | 'y:drz':*AB"
          ],
          [
            "'t:drz':ABC | 'x:drz':ABC | 't:drz':*ABC | 'x:drz':*ABC",
            "'u:drz':ABC | 'y:drz':ABC | 'u:drz':*ABC | 'y:drz':*ABC"
          ]
        ],
        [
          [
            "'t:telev':A | 'x:telev':A | 't:telev':*A | 'x:telev':*A",
            "'u:telev':A | 'y:telev':A | 'u:telev':*A | 'y:telev':*A"
          ],
          [
            "'t:telev':AB | 'x:telev':AB | 't:telev':*AB | 'x:telev':*AB",
            "'u:telev':AB | 'y:telev':AB | 'u:telev':*AB | 'y:telev':*AB"
          ],
          [
            "'t:telev':ABC | 'x:telev':ABC | 't:telev':*ABC | 'x:telev':*ABC",
            "'u:telev':ABC | 'y:telev':ABC | 'u:telev':*ABC | 'y:telev':*ABC"
          ]
        ],
        [
          [
            "'t:ste':A | 'x:ste':A | 't:ste':*A | 'x:ste':*A",
            "'u:ste':A | 'y:ste':A | 'u:ste':*A | 'y:ste':*A"
          ],
          [
            "'t:ste':AB | 'x:ste':AB | 't:ste':*AB | 'x:ste':*AB",
            "'u:ste':AB | 'y:ste':AB | 'u:ste':*AB | 'y:ste':*AB"
          ],
          [
            "'t:ste':ABC | 'x:ste':ABC | 't:ste':*ABC | 'x:ste':*ABC",
            "'u:ste':ABC | 'y:ste':ABC | 'u:ste':*ABC | 'y:ste':*ABC"
          ]
        ]
      ],
      "tierFormulas": [
        "{\"formula\":{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":1,\"kind\":\"leaf\"},{\"index\":2,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"direct\"}",
        "{\"formula\":{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":1,\"kind\":\"leaf\"},{\"index\":2,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"morphology\"}",
        "{\"formula\":{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":1,\"kind\":\"leaf\"},{\"index\":2,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"synonym\"}",
        "{\"formula\":{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":1,\"kind\":\"leaf\"},{\"index\":2,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"typo\"}"
      ]
    }
  },
  {
    "name": "phrase",
    "rendering": {
      "edges": "[{\"end\":1,\"leaves\":[0,1,1,1],\"start\":0},{\"end\":2,\"leaves\":[2,3,3,3],\"start\":1}]",
      "leadingTitle": "null",
      "leaves": [
        "{\"items\":[{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:na\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:na\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"t:na\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"x:na\"}],\"kind\":\"or\"},{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stenu\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stenu\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"t:stenu\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"x:stenu\"}],\"kind\":\"or\"}],\"kind\":\"phrase\"}",
        "{\"items\":[{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:na\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:na\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"t:na\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"x:na\"}],\"kind\":\"or\"},{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:stenu\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:stenu\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"t:stenu\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"x:stenu\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:c\"}],\"kind\":\"or\"}],\"kind\":\"phrase\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:drzak\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:drzak\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"t:drzak\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"x:drzak\"}],\"kind\":\"or\"}",
        "{\"items\":[{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"t:drzak\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"x:drzak\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"t:drzak\"},{\"kind\":\"lexeme\",\"prefix\":true,\"text\":\"x:drzak\"},{\"kind\":\"lexeme\",\"prefix\":false,\"text\":\"m:u\"}],\"kind\":\"or\"}"
      ],
      "prefilter": "( ( 't:na' | 'x:na' | 't:na':* | 'x:na':* ) <-> ( 't:stenu' | 'x:stenu' | 't:stenu':* | 'x:stenu':* | 'm:c' ) | ( 'u:na' | 'y:na' | 'u:na':* | 'y:na':* ) & ( 'u:stenu' | 'y:stenu' | 'u:stenu':* | 'y:stenu':* | 'n:c' ) ) & ( 't:drzak' | 'x:drzak' | 't:drzak':* | 'x:drzak':* | 'm:u' | 'u:drzak' | 'y:drzak' | 'u:drzak':* | 'y:drzak':* | 'n:u' )",
      "queryKey": "na stenu drzak",
      "renderedLeaves": [
        "( 't:na' | 'x:na' | 't:na':* | 'x:na':* ) <-> ( 't:stenu' | 'x:stenu' | 't:stenu':* | 'x:stenu':* )",
        "( 't:na' | 'x:na' | 't:na':* | 'x:na':* ) <-> ( 't:stenu' | 'x:stenu' | 't:stenu':* | 'x:stenu':* | 'm:c' )",
        "'t:drzak' | 'x:drzak' | 't:drzak':* | 'x:drzak':*",
        "'t:drzak' | 'x:drzak' | 't:drzak':* | 'x:drzak':* | 'm:u'"
      ],
      "scoreSlots": [
        [
          0,
          1,
          1,
          1
        ],
        [
          2,
          3,
          3,
          3
        ]
      ],
      "scoreTriples": [
        [
          [
            "( 't:na':A | 'x:na':A | 't:na':*A | 'x:na':*A ) <-> ( 't:stenu':A | 'x:stenu':A | 't:stenu':*A | 'x:stenu':*A )",
            "( 'u:na':A | 'y:na':A | 'u:na':*A | 'y:na':*A ) & ( 'u:stenu':A | 'y:stenu':A | 'u:stenu':*A | 'y:stenu':*A )"
          ],
          [
            "( 't:na':AB | 'x:na':AB | 't:na':*AB | 'x:na':*AB ) <-> ( 't:stenu':AB | 'x:stenu':AB | 't:stenu':*AB | 'x:stenu':*AB )",
            "( 'u:na':AB | 'y:na':AB | 'u:na':*AB | 'y:na':*AB ) & ( 'u:stenu':AB | 'y:stenu':AB | 'u:stenu':*AB | 'y:stenu':*AB )"
          ],
          [
            "( 't:na':ABC | 'x:na':ABC | 't:na':*ABC | 'x:na':*ABC ) <-> ( 't:stenu':ABC | 'x:stenu':ABC | 't:stenu':*ABC | 'x:stenu':*ABC )",
            "( 'u:na':ABC | 'y:na':ABC | 'u:na':*ABC | 'y:na':*ABC ) & ( 'u:stenu':ABC | 'y:stenu':ABC | 'u:stenu':*ABC | 'y:stenu':*ABC )"
          ]
        ],
        [
          [
            "( 't:na':A | 'x:na':A | 't:na':*A | 'x:na':*A ) <-> ( 't:stenu':A | 'x:stenu':A | 't:stenu':*A | 'x:stenu':*A | 'm:c':A )",
            "( 'u:na':A | 'y:na':A | 'u:na':*A | 'y:na':*A ) & ( 'u:stenu':A | 'y:stenu':A | 'u:stenu':*A | 'y:stenu':*A | 'n:c':A )"
          ],
          [
            "( 't:na':AB | 'x:na':AB | 't:na':*AB | 'x:na':*AB ) <-> ( 't:stenu':AB | 'x:stenu':AB | 't:stenu':*AB | 'x:stenu':*AB | 'm:c':AB )",
            "( 'u:na':AB | 'y:na':AB | 'u:na':*AB | 'y:na':*AB ) & ( 'u:stenu':AB | 'y:stenu':AB | 'u:stenu':*AB | 'y:stenu':*AB | 'n:c':AB )"
          ],
          [
            "( 't:na':ABC | 'x:na':ABC | 't:na':*ABC | 'x:na':*ABC ) <-> ( 't:stenu':ABC | 'x:stenu':ABC | 't:stenu':*ABC | 'x:stenu':*ABC | 'm:c':ABC )",
            "( 'u:na':ABC | 'y:na':ABC | 'u:na':*ABC | 'y:na':*ABC ) & ( 'u:stenu':ABC | 'y:stenu':ABC | 'u:stenu':*ABC | 'y:stenu':*ABC | 'n:c':ABC )"
          ]
        ],
        [
          [
            "'t:drzak':A | 'x:drzak':A | 't:drzak':*A | 'x:drzak':*A",
            "'u:drzak':A | 'y:drzak':A | 'u:drzak':*A | 'y:drzak':*A"
          ],
          [
            "'t:drzak':AB | 'x:drzak':AB | 't:drzak':*AB | 'x:drzak':*AB",
            "'u:drzak':AB | 'y:drzak':AB | 'u:drzak':*AB | 'y:drzak':*AB"
          ],
          [
            "'t:drzak':ABC | 'x:drzak':ABC | 't:drzak':*ABC | 'x:drzak':*ABC",
            "'u:drzak':ABC | 'y:drzak':ABC | 'u:drzak':*ABC | 'y:drzak':*ABC"
          ]
        ],
        [
          [
            "'t:drzak':A | 'x:drzak':A | 't:drzak':*A | 'x:drzak':*A | 'm:u':A",
            "'u:drzak':A | 'y:drzak':A | 'u:drzak':*A | 'y:drzak':*A | 'n:u':A"
          ],
          [
            "'t:drzak':AB | 'x:drzak':AB | 't:drzak':*AB | 'x:drzak':*AB | 'm:u':AB",
            "'u:drzak':AB | 'y:drzak':AB | 'u:drzak':*AB | 'y:drzak':*AB | 'n:u':AB"
          ],
          [
            "'t:drzak':ABC | 'x:drzak':ABC | 't:drzak':*ABC | 'x:drzak':*ABC | 'm:u':ABC",
            "'u:drzak':ABC | 'y:drzak':ABC | 'u:drzak':*ABC | 'y:drzak':*ABC | 'n:u':ABC"
          ]
        ]
      ],
      "tierFormulas": [
        "{\"formula\":{\"items\":[{\"index\":0,\"kind\":\"leaf\"},{\"index\":2,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"direct\"}",
        "{\"formula\":{\"items\":[{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"morphology\"}",
        "{\"formula\":{\"items\":[{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"synonym\"}",
        "{\"formula\":{\"items\":[{\"index\":1,\"kind\":\"leaf\"},{\"index\":3,\"kind\":\"leaf\"}],\"kind\":\"and\"},\"mechanism\":\"typo\"}"
      ]
    }
  }
]`;
